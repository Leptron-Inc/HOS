import {
  appendAudit,
  eraseHistory,
  etag,
  NotFoundError,
  publishEvent,
  StateConflictError,
  uuidv7,
  VersionConflictError,
  type IdempotencyStore,
  type IdempotentRequest,
  type Selectable,
  type TenantDatabase,
  type TenantTx,
  type WriteResult,
} from '../../kernel/public.js';
import type { ConfigurationService } from '../configuration/public/index.js';
import { requirePermission } from '../iam/public/authorizer.js';
import {
  DataRequestModuleCompleted,
  type DataSubjectExportPage,
} from '../security/public/index.js';
import { CRM_MANIFEST, type CrmTables } from './crm.manifest.js';
import {
  AUDIT_GUEST_READS,
  ConsentChanged,
  GuestCreated,
  GuestErased,
  GuestMerged,
  GuestUpdated,
  type ConsentChannel,
  type ConsentPurpose,
  type ConsentRecordView,
  type DuplicateCandidate,
  type GuestStayView,
  type GuestSummary,
  type GuestView,
} from './public/contracts.js';

type Tx = TenantTx<CrmTables>;
type GuestRow = Selectable<CrmTables['app.crm_guest']>;

export interface GuestInput {
  readonly given_name: string;
  readonly family_name: string;
  readonly email?: string | null | undefined;
  readonly phone?: string | null | undefined;
  readonly nationality?: string | null | undefined;
  readonly date_of_birth?: string | null | undefined;
  readonly language?: string | null | undefined;
  readonly notes?: string | null | undefined;
  readonly preferences?: Readonly<Record<string, string>> | undefined;
}
export type GuestChanges = { readonly [K in keyof GuestInput]?: GuestInput[K] | undefined } & {
  readonly status?: 'active' | 'inactive' | undefined;
};

const PROFILE_FIELDS = [
  'given_name',
  'family_name',
  'email',
  'phone',
  'nationality',
  'date_of_birth',
  'language',
  'notes',
] as const;
/** Stays that make erasure premature (the guest is booked or in house): retention safeguard. */
const ACTIVE_STAY_STATUSES = ['pending', 'confirmed', 'in_house'];

const displayName = (g: Pick<GuestRow, 'given_name' | 'family_name' | 'status'>) =>
  g.status === 'erased' ? '[erased]' : `${g.given_name ?? ''} ${g.family_name ?? ''}`.trim();

export const guestView = (g: GuestRow): GuestView => ({
  id: g.id,
  given_name: g.given_name,
  family_name: g.family_name,
  email: g.email,
  phone: g.phone,
  nationality: g.nationality,
  date_of_birth: g.date_of_birth,
  language: g.language,
  notes: g.notes,
  preferences: g.preferences,
  status: g.status,
  merged_into: g.merged_into,
  version: g.version,
  created_at: g.created_at.toISOString(),
  updated_at: g.updated_at.toISOString(),
});
const summary = (g: GuestRow): GuestSummary => ({
  id: g.id,
  display_name: displayName(g),
  status: g.status,
});
const consentView = (c: Selectable<CrmTables['app.crm_consent']>): ConsentRecordView => ({
  id: c.id,
  purpose: c.purpose,
  channel: c.channel,
  status: c.status,
  source: c.source,
  jurisdiction_basis: c.jurisdiction_basis,
  recorded_at: c.recorded_at.toISOString(),
});

/**
 * B3 CRM & Guest Profile (module map B3; SPEC_B3 draft). Profiles, preferences, append-only consent,
 * stay history (read copy from B2 events), duplicate detection, staff-initiated merging, and the P7
 * data-subject export and erasure participation. Defaults for open decisions (Q-07 merge contract,
 * U-013 retention) are conservative and recorded in the specification.
 */
export class GuestService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly idempotency: IdempotencyStore,
    private readonly configuration: ConfigurationService,
  ) {}

  // ---------------------------------------------------------------- profiles

  search(query: {
    text: string | null;
    email: string | null;
    phone: string | null;
  }): Promise<GuestSummary[]> {
    requirePermission('crm:guest:read');
    return this.tx(async (tx) => {
      let q = tx.db
        .selectFrom('app.crm_guest')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('status', 'in', ['active', 'inactive']);
      if (query.email !== null)
        q = q.where((eb) => eb(eb.fn('lower', ['email']), '=', query.email?.toLowerCase() ?? ''));
      if (query.phone !== null) q = q.where('phone', '=', query.phone);
      if (query.text !== null) {
        const prefix = `${query.text.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        q = q.where((eb) =>
          eb.or([
            eb(eb.fn('lower', ['family_name']), 'like', prefix),
            eb(eb.fn('lower', ['given_name']), 'like', prefix),
          ]),
        );
      }
      return (
        await q.orderBy('family_name').orderBy('given_name').orderBy('id').limit(50).execute()
      ).map(summary);
    });
  }

  create(input: GuestInput, request: IdempotentRequest): Promise<WriteResult> {
    requirePermission('crm:guest:write');
    return this.tx((tx) =>
      this.idempotency.run(tx, CRM_MANIFEST, request, async () => {
        const id = uuidv7();
        const row = await tx.db
          .insertInto('app.crm_guest')
          .values({
            id,
            organization_id: tx.context.tenant.organizationId,
            given_name: input.given_name,
            family_name: input.family_name,
            email: input.email ?? null,
            phone: input.phone ?? null,
            nationality: input.nationality ?? null,
            date_of_birth: input.date_of_birth ?? null,
            language: input.language ?? null,
            notes: input.notes ?? null,
            preferences: input.preferences ?? {},
            status: 'active',
            created_by: tx.context.actor.id,
            updated_by: tx.context.actor.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        const changes: Record<string, { after: unknown }> = { status: { after: 'active' } };
        for (const f of PROFILE_FIELDS) if (row[f] !== null) changes[f] = { after: row[f] };
        await this.audit(tx, 'crm.guest.created', id, 1, changes);
        await publishEvent(tx, GuestCreated, { guest_id: id });
        return { status: 201, headers: { etag: etag(1) }, body: guestView(row) };
      }),
    );
  }

  /** Reads a profile; audited when the organization's setting requires it (default: always). */
  async get(id: string): Promise<GuestView> {
    requirePermission('crm:guest:read');
    const auditReads =
      (await this.configuration.resolve(null)).settings[AUDIT_GUEST_READS.key]?.value !== false;
    return this.tx(async (tx) => {
      const row = await this.load(tx, id);
      if (auditReads) {
        await appendAudit(tx, CRM_MANIFEST, {
          table: 'guest_read',
          action: 'crm.guest.read',
          entityType: 'guest',
          entityId: id,
          entityVersion: row.version,
          changes: { fields: { after: 'profile' } },
        });
      }
      return guestView(row);
    });
  }

  /** Internal interface for B2: existence and display name of an active guest. */
  summaryOf(id: string): Promise<GuestSummary | null> {
    return this.tx(async (tx) => {
      const row = await tx.db
        .selectFrom('app.crm_guest')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('id', '=', id)
        .executeTakeFirst();
      return row === undefined ? null : summary(row);
    });
  }

  update(id: string, expectedVersion: number, changes: GuestChanges): Promise<GuestView> {
    requirePermission('crm:guest:write');
    return this.tx(async (tx) => {
      const current = await this.load(tx, id, true);
      if (current.status === 'merged' || current.status === 'erased')
        throw new StateConflictError(`crm.guest_${current.status}`);
      if (current.version !== expectedVersion) throw new VersionConflictError(current.version);
      const next: Record<string, unknown> = {};
      for (const f of PROFILE_FIELDS) if (changes[f] !== undefined) next[f] = changes[f];
      if (changes.preferences !== undefined) next.preferences = changes.preferences;
      if (changes.status !== undefined) next.status = changes.status;
      const updated = await tx.db
        .updateTable('app.crm_guest')
        .set({
          ...next,
          version: current.version + 1,
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        })
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('id', '=', id)
        .where('version', '=', expectedVersion)
        .returningAll()
        .executeTakeFirst();
      if (updated === undefined) throw new VersionConflictError();
      const diff: Record<string, { before: unknown; after: unknown }> = {};
      for (const [key, value] of Object.entries(next)) {
        const before = current[key as keyof GuestRow];
        if (JSON.stringify(before) !== JSON.stringify(value)) diff[key] = { before, after: value };
      }
      await this.audit(tx, 'crm.guest.updated', id, updated.version, diff);
      await publishEvent(tx, GuestUpdated, {
        guest_id: id,
        version: updated.version,
        status: updated.status,
      });
      return guestView(updated);
    });
  }

  // ---------------------------------------------------------------- consent (append-only)

  recordConsent(
    guestId: string,
    input: {
      purpose: ConsentPurpose;
      channel: ConsentChannel;
      status: 'granted' | 'withdrawn';
      source: 'staff' | 'guest' | 'import';
      jurisdiction_basis: string | null;
    },
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('crm:consent:write');
    return this.tx((tx) =>
      this.idempotency.run(tx, CRM_MANIFEST, request, async () => {
        const guest = await this.load(tx, guestId, true);
        if (guest.status === 'merged' || guest.status === 'erased')
          throw new StateConflictError(`crm.guest_${guest.status}`);
        const row = await tx.db
          .insertInto('app.crm_consent')
          .values({
            id: uuidv7(),
            organization_id: tx.context.tenant.organizationId,
            guest_id: guestId,
            purpose: input.purpose,
            channel: input.channel,
            status: input.status,
            source: input.source,
            jurisdiction_basis: input.jurisdiction_basis,
            recorded_by: tx.context.actor.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await appendAudit(tx, CRM_MANIFEST, {
          table: 'app.crm_consent',
          action: 'crm.consent.recorded',
          entityType: 'guest',
          entityId: guestId,
          entityVersion: null,
          changes: {
            purpose: { after: input.purpose },
            channel: { after: input.channel },
            status: { after: input.status },
            source: { after: input.source },
          },
        });
        await publishEvent(tx, ConsentChanged, {
          guest_id: guestId,
          purpose: input.purpose,
          channel: input.channel,
          status: input.status,
        });
        return { status: 201, headers: {}, body: consentView(row) };
      }),
    );
  }

  /** Full consent history (including profiles merged into this one) and the current value per purpose and channel. */
  consents(
    guestId: string,
  ): Promise<{ current: ConsentRecordView[]; history: ConsentRecordView[] }> {
    requirePermission('crm:guest:read');
    return this.tx(async (tx) => {
      await this.load(tx, guestId);
      const ids = await this.lineage(tx, guestId);
      const rows = await tx.db
        .selectFrom('app.crm_consent')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('guest_id', 'in', ids)
        .orderBy('recorded_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1000)
        .execute();
      const current = new Map<string, ConsentRecordView>();
      for (const row of rows) {
        const key = `${row.purpose}|${row.channel}`;
        if (!current.has(key)) current.set(key, consentView(row));
      }
      return { current: [...current.values()], history: rows.map(consentView) };
    });
  }

  /** Internal interface for B5 (module map): the current consent for a purpose and channel. */
  currentConsent(
    guestId: string,
    purpose: ConsentPurpose,
    channel: ConsentChannel,
  ): Promise<boolean> {
    return this.tx(async (tx) => {
      const ids = await this.lineage(tx, guestId);
      const latest = await tx.db
        .selectFrom('app.crm_consent')
        .select(['status'])
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('guest_id', 'in', ids)
        .where('purpose', '=', purpose)
        .where('channel', '=', channel)
        .orderBy('recorded_at', 'desc')
        .orderBy('id', 'desc')
        .executeTakeFirst();
      return latest?.status === 'granted';
    });
  }

  // ---------------------------------------------------------------- duplicates and merging

  /** Candidates sharing an email or phone, or the same full name and date of birth. Never merged automatically. */
  duplicates(guestId: string): Promise<DuplicateCandidate[]> {
    requirePermission('crm:guest:read');
    return this.tx(async (tx) => {
      const g = await this.load(tx, guestId);
      const orgId = tx.context.tenant.organizationId;
      const rows = await tx.db
        .selectFrom('app.crm_guest')
        .selectAll()
        .where('organization_id', '=', orgId)
        .where('id', '<>', guestId)
        .where('status', 'in', ['active', 'inactive'])
        .where((eb) =>
          eb.or([
            ...(g.email !== null
              ? [eb(eb.fn('lower', ['email']), '=', g.email.toLowerCase())]
              : []),
            ...(g.phone !== null ? [eb('phone', '=', g.phone)] : []),
            ...(g.date_of_birth !== null && g.given_name !== null && g.family_name !== null
              ? [
                  eb.and([
                    eb('date_of_birth', '=', g.date_of_birth),
                    eb(eb.fn('lower', ['given_name']), '=', g.given_name.toLowerCase()),
                    eb(eb.fn('lower', ['family_name']), '=', g.family_name.toLowerCase()),
                  ]),
                ]
              : []),
            eb.val(false),
          ]),
        )
        .limit(50)
        .execute();
      return rows.map((r) => {
        const reasons: DuplicateCandidate['reasons'][number][] = [];
        if (g.email !== null && r.email?.toLowerCase() === g.email.toLowerCase())
          reasons.push('email');
        if (g.phone !== null && r.phone === g.phone) reasons.push('phone');
        if (
          g.date_of_birth !== null &&
          r.date_of_birth === g.date_of_birth &&
          r.given_name?.toLowerCase() === g.given_name?.toLowerCase() &&
          r.family_name?.toLowerCase() === g.family_name?.toLowerCase()
        )
          reasons.push('name_and_date_of_birth');
        return { guest: summary(r), reasons };
      });
    });
  }

  /**
   * Merges `mergedId` into `survivorId` (Q-07 default, recorded in SPEC_B3): staff-initiated, both
   * versions checked, the survivor keeps its own values and only fills empty ones, consent history is
   * never rewritten (it is read across the merged profiles), stays move to the survivor, the merged
   * profile is kept with status `merged`, and the merge is recorded and audited.
   */
  merge(
    survivorId: string,
    input: { merged_id: string; survivor_version: number; merged_version: number; reason: string },
  ): Promise<GuestView> {
    requirePermission('crm:guest:merge');
    if (survivorId === input.merged_id) throw new StateConflictError('crm.merge_same_guest');
    return this.tx(async (tx) => {
      const orgId = tx.context.tenant.organizationId;
      // Lock both rows in a fixed order (by id) so concurrent merges cannot deadlock.
      const locked = await tx.db
        .selectFrom('app.crm_guest')
        .selectAll()
        .where('organization_id', '=', orgId)
        .where('id', 'in', [survivorId, input.merged_id])
        .orderBy('id')
        .forUpdate()
        .execute();
      const survivor = locked.find((g) => g.id === survivorId);
      const merged = locked.find((g) => g.id === input.merged_id);
      if (survivor === undefined || merged === undefined) throw new NotFoundError();
      for (const g of [survivor, merged])
        if (g.status === 'merged' || g.status === 'erased')
          throw new StateConflictError(`crm.guest_${g.status}`);
      if (survivor.version !== input.survivor_version)
        throw new VersionConflictError(survivor.version);
      if (merged.version !== input.merged_version) throw new VersionConflictError(merged.version);

      const filled: Record<string, unknown> = {};
      for (const f of PROFILE_FIELDS)
        if (survivor[f] === null && merged[f] !== null) filled[f] = merged[f];
      const preferences = { ...merged.preferences, ...survivor.preferences };
      const updatedSurvivor = await tx.db
        .updateTable('app.crm_guest')
        .set({
          ...filled,
          preferences,
          version: survivor.version + 1,
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        })
        .where('organization_id', '=', orgId)
        .where('id', '=', survivorId)
        .returningAll()
        .executeTakeFirstOrThrow();
      const updatedMerged = await tx.db
        .updateTable('app.crm_guest')
        .set({
          status: 'merged',
          merged_into: survivorId,
          version: merged.version + 1,
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        })
        .where('organization_id', '=', orgId)
        .where('id', '=', input.merged_id)
        .returningAll()
        .executeTakeFirstOrThrow();
      // Profiles previously merged into the absorbed one now point at the survivor directly
      // (one level of lineage), each change audited like any other version.
      const children = await tx.db
        .selectFrom('app.crm_guest')
        .select(['id', 'version'])
        .where('organization_id', '=', orgId)
        .where('merged_into', '=', input.merged_id)
        .forUpdate()
        .execute();
      for (const child of children) {
        const moved = await tx.db
          .updateTable('app.crm_guest')
          .set({
            merged_into: survivorId,
            version: child.version + 1,
            updated_at: new Date(),
            updated_by: tx.context.actor.id,
          })
          .where('organization_id', '=', orgId)
          .where('id', '=', child.id)
          .returning(['version'])
          .executeTakeFirstOrThrow();
        await this.audit(tx, 'crm.guest.merge_repointed', child.id, moved.version, {
          merged_into: { before: input.merged_id, after: survivorId },
        });
      }
      await tx.db
        .updateTable('app.crm_guest_stay')
        .set((eb) => ({
          guest_id: survivorId,
          version: eb('version', '+', 1),
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        }))
        .where('organization_id', '=', orgId)
        .where('guest_id', '=', input.merged_id)
        .execute();
      await tx.db
        .insertInto('app.crm_guest_merge')
        .values({
          id: uuidv7(),
          organization_id: orgId,
          survivor_id: survivorId,
          merged_id: input.merged_id,
          reason: input.reason,
          merged_by: tx.context.actor.id,
        })
        .execute();
      const filledDiff: Record<string, { before: unknown; after: unknown }> = {};
      for (const [k, v] of Object.entries(filled)) filledDiff[k] = { before: null, after: v };
      await this.audit(tx, 'crm.guest.merge_survivor', survivorId, updatedSurvivor.version, {
        ...filledDiff,
        status: { before: survivor.status, after: updatedSurvivor.status },
      });
      await this.audit(tx, 'crm.guest.merged', input.merged_id, updatedMerged.version, {
        status: { before: merged.status, after: 'merged' },
        merged_into: { before: null, after: survivorId },
      });
      await publishEvent(tx, GuestMerged, { survivor_id: survivorId, merged_id: input.merged_id });
      return guestView(updatedSurvivor);
    });
  }

  // ---------------------------------------------------------------- stays (read copy from B2)

  stays(guestId: string): Promise<GuestStayView[]> {
    requirePermission('crm:guest:read');
    return this.tx(async (tx) => {
      await this.load(tx, guestId);
      const rows = await tx.db
        .selectFrom('app.crm_guest_stay')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('guest_id', '=', guestId)
        .orderBy('arrival', 'desc')
        .limit(500)
        .execute();
      return rows.map((s) => ({
        reservation_id: s.reservation_id,
        property_id: s.property_id,
        arrival: s.arrival,
        departure: s.departure,
        status: s.status,
      }));
    });
  }

  /**
   * Event consumer step (B2 reservation events): upserts the stay copy. Events can arrive more than
   * once and out of order; the reservation version decides which state is newer.
   */
  async recordStay(
    tx: Tx,
    stay: {
      reservation_id: string;
      guest_id: string;
      property_id: string;
      arrival: string;
      departure: string;
      status: string;
      version: number;
    },
  ): Promise<void> {
    const orgId = tx.context.tenant.organizationId;
    const guest = await tx.db
      .selectFrom('app.crm_guest')
      .select(['id', 'merged_into'])
      .where('organization_id', '=', orgId)
      .where('id', '=', stay.guest_id)
      .executeTakeFirst();
    if (guest === undefined) return; // unknown guest: nothing to copy
    const guestId = guest.merged_into ?? guest.id;
    await tx.db
      .insertInto('app.crm_guest_stay')
      .values({
        organization_id: orgId,
        reservation_id: stay.reservation_id,
        guest_id: guestId,
        property_id: stay.property_id,
        arrival: stay.arrival,
        departure: stay.departure,
        status: stay.status,
        version: stay.version,
        updated_by: tx.context.actor.id,
      })
      .onConflict((oc) =>
        oc
          .columns(['organization_id', 'reservation_id'])
          .doUpdateSet({
            guest_id: guestId,
            arrival: stay.arrival,
            departure: stay.departure,
            status: stay.status,
            version: stay.version,
            updated_at: new Date(),
            updated_by: tx.context.actor.id,
          })
          .where('app.crm_guest_stay.version', '<', stay.version),
      )
      .execute();
  }

  // ---------------------------------------------------------------- P7 data-subject requests

  /** Access-request exporter (closure item B): only this guest's own data. */
  exportGuestPage(guestId: string): Promise<DataSubjectExportPage> {
    return this.tx(async (tx) => {
      const orgId = tx.context.tenant.organizationId;
      const guest = await tx.db
        .selectFrom('app.crm_guest')
        .selectAll()
        .where('organization_id', '=', orgId)
        .where('id', '=', guestId)
        .executeTakeFirst();
      if (guest === undefined) return { records: [], next: null };
      const consents = await tx.db
        .selectFrom('app.crm_consent')
        .selectAll()
        .where('organization_id', '=', orgId)
        .where('guest_id', '=', guestId)
        .orderBy('recorded_at')
        .limit(5000)
        .execute();
      const stays = await tx.db
        .selectFrom('app.crm_guest_stay')
        .selectAll()
        .where('organization_id', '=', orgId)
        .where('guest_id', '=', guestId)
        .orderBy('arrival')
        .limit(5000)
        .execute();
      const view = guestView(guest);
      return {
        records: [
          {
            type: 'guest_profile',
            given_name: view.given_name,
            family_name: view.family_name,
            email: view.email,
            phone: view.phone,
            nationality: view.nationality,
            date_of_birth: view.date_of_birth,
            language: view.language,
            notes: view.notes,
            preferences: view.preferences,
            status: view.status,
            created_at: view.created_at,
          },
          ...consents.map((c) => ({
            type: 'consent',
            purpose: c.purpose,
            channel: c.channel,
            status: c.status,
            source: c.source,
            recorded_at: c.recorded_at.toISOString(),
          })),
          ...stays.map((s) => ({
            type: 'stay',
            property_id: s.property_id,
            arrival: s.arrival,
            departure: s.departure,
            status: s.status,
          })),
        ],
        next: null,
      };
    });
  }

  /**
   * Erasure (E-34, E-36): personal fields are removed from the profile and its history; the profile
   * row, consent records (proof of what was permitted) and stay references are kept, because
   * retention obligations may apply to them (U-013, D-012). While the guest has a pending, confirmed
   * or in-house stay, erasure is deferred: nothing is changed and the request stays open.
   */
  async eraseGuestForRequest(
    tx: Tx,
    requestId: string,
    guestId: string,
  ): Promise<'erased' | 'deferred' | 'not_found'> {
    const orgId = tx.context.tenant.organizationId;
    const guest = await tx.db
      .selectFrom('app.crm_guest')
      .selectAll()
      .where('organization_id', '=', orgId)
      .where('id', '=', guestId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (guest === undefined) {
      await publishEvent(tx, DataRequestModuleCompleted, { request_id: requestId, module: 'crm' });
      return 'not_found';
    }
    const active = await tx.db
      .selectFrom('app.crm_guest_stay')
      .select(['reservation_id'])
      .where('organization_id', '=', orgId)
      .where('guest_id', '=', guestId)
      .where('status', 'in', ACTIVE_STAY_STATUSES)
      .limit(1)
      .executeTakeFirst();
    if (active !== undefined) {
      await this.audit(tx, 'crm.guest.erasure_deferred', guestId, guest.version, {
        status: { before: guest.status, after: guest.status },
      });
      return 'deferred';
    }
    if (guest.status !== 'erased') {
      const updated = await tx.db
        .updateTable('app.crm_guest')
        .set({
          given_name: null,
          family_name: null,
          email: null,
          phone: null,
          nationality: null,
          date_of_birth: null,
          language: null,
          notes: null,
          preferences: {},
          status: 'erased',
          erased_at: new Date(),
          version: guest.version + 1,
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        })
        .where('organization_id', '=', orgId)
        .where('id', '=', guestId)
        .returningAll()
        .executeTakeFirstOrThrow();
      const erased = await eraseHistory(
        tx,
        CRM_MANIFEST,
        'app.crm_guest',
        guestId,
        'data_subject_request',
        requestId,
      );
      if (erased < 1) throw new Error('history erasure removed no versions');
      const changes: Record<string, { before: unknown; after: unknown }> = {
        status: { before: guest.status, after: 'erased' },
      };
      for (const f of PROFILE_FIELDS)
        if (guest[f] !== null) changes[f] = { before: guest[f], after: null };
      await this.audit(tx, 'crm.guest.erased', guestId, updated.version, changes);
      await publishEvent(tx, GuestErased, { guest_id: guestId });
    }
    await publishEvent(tx, DataRequestModuleCompleted, { request_id: requestId, module: 'crm' });
    return 'erased';
  }

  // ---------------------------------------------------------------- helpers

  /** The guest and every profile merged into it (consent and stays are read across them). */
  private async lineage(tx: Tx, guestId: string): Promise<string[]> {
    const merged = await tx.db
      .selectFrom('app.crm_guest')
      .select(['id'])
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('merged_into', '=', guestId)
      .limit(1000)
      .execute();
    return [guestId, ...merged.map((m) => m.id)];
  }

  private async load(tx: Tx, id: string, lock = false): Promise<GuestRow> {
    let q = tx.db
      .selectFrom('app.crm_guest')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('id', '=', id);
    if (lock) q = q.forNoKeyUpdate();
    const row = await q.executeTakeFirst();
    if (row === undefined) throw new NotFoundError();
    return row;
  }

  private audit(
    tx: Tx,
    action: string,
    entityId: string,
    version: number,
    changes: Record<string, { before?: unknown; after?: unknown }>,
  ): Promise<string> {
    return appendAudit(tx, CRM_MANIFEST, {
      table: 'app.crm_guest',
      action,
      entityType: 'guest',
      entityId,
      entityVersion: version,
      changes,
    });
  }

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction<CrmTables, T>(CRM_MANIFEST, work);
  }
}
