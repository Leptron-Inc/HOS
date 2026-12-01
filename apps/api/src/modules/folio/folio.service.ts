import {
  appendAudit,
  isUniqueViolation,
  NotFoundError,
  publishEvent,
  StateConflictError,
  uuidv7,
  ValidationError,
  VersionConflictError,
  type IdempotencyStore,
  type IdempotentRequest,
  type Selectable,
  type TenantDatabase,
  type TenantTx,
  type WriteResult,
  postingGate,
} from '../../kernel/public.js';
import { requirePermission } from '../iam/public/authorizer.js';
import type { ReservationService } from '../reservation/public/index.js';
import { FOLIO_MANIFEST, type FolioTables, type PostingKind } from './folio.manifest.js';
import {
  FolioClosed,
  FolioTransferred,
  PostingCreated,
  PostingReversed,
  type FolioView,
  type PostingView,
} from './public/contracts.js';

type Tx = TenantTx<FolioTables>;
type FolioRow = Selectable<FolioTables['app.fol_folio']>;
type PostingRow = Selectable<FolioTables['app.fol_posting']>;

const SCALE = 10_000n;
/** Exact signed decimal arithmetic on 4-decimal strings (E-06): never JavaScript floats. */
function toScaled(value: string): bigint {
  const negative = value.startsWith('-');
  const [whole = '0', fraction = ''] = value.replace('-', '').split('.');
  const scaled = BigInt(whole) * SCALE + BigInt(fraction.padEnd(4, '0').slice(0, 4));
  return negative ? -scaled : scaled;
}
function fromScaled(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  return `${negative ? '-' : ''}${(abs / SCALE).toString()}.${(abs % SCALE).toString().padStart(4, '0')}`;
}

const postingView = (p: PostingRow, corrected: boolean): PostingView => ({
  id: p.id,
  kind: p.kind,
  description: p.description,
  amount: p.amount,
  currency: p.currency,
  business_date: p.business_date,
  source: p.source,
  corrects_posting_id: p.corrects_posting_id,
  corrected,
  reason: p.reason,
  tax_status: p.tax_status,
  created_at: p.created_at.toISOString(),
});

/**
 * F1 Folio Management (module map F1; SPEC_F1 draft). Defaults recorded in the draft:
 *  - one folio per reservation (Q-28), in the reservation's currency, no conversion (U-014);
 *  - postings are append-only; a posting is reversed or transferred at most once;
 *  - a room night is charged automatically once it has begun (property calendar) while the guest is
 *    in house; after an early check-out, nights from the check-out date on are not charged;
 *  - taxes are not calculated until F6 exists (each posting says so); payments arrive from M5;
 *  - a folio closes only at a zero balance (conservative default for Q-32).
 */
export class FolioService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly idempotency: IdempotencyStore,
    private readonly reservations: ReservationService,
  ) {}

  /** The reservation's folio, opened and brought up to date with due room charges. */
  async forReservation(propertyId: string, reservationId: string): Promise<FolioView> {
    requirePermission('folio:read', { propertyId });
    const folio = await this.postDueRoomCharges(propertyId, reservationId);
    if (folio === null) throw new StateConflictError('folio.not_open_before_check_in');
    return this.view(propertyId, folio.id);
  }

  /**
   * Internal interface for O1: the folio balance of a checked-in reservation, with due room nights
   * posted first. No staff permission: O1 authorizes. Null before check-in.
   */
  async balanceFor(
    propertyId: string,
    reservationId: string,
  ): Promise<{
    folio_id: string;
    currency: string;
    balance: string;
    status: 'open' | 'closed';
  } | null> {
    const folio = await this.postDueRoomCharges(propertyId, reservationId);
    if (folio === null) return null;
    const view = await this.view(propertyId, folio.id);
    return {
      folio_id: view.id,
      currency: view.currency,
      balance: view.summary.balance,
      status: view.status,
    };
  }

  async get(propertyId: string, folioId: string): Promise<FolioView> {
    requirePermission('folio:read', { propertyId });
    return this.view(propertyId, folioId);
  }

  /**
   * Opens the folio of a checked-in reservation (idempotent) and posts every due room night that is
   * not posted yet. Used by the API, the check-in consumer path and the nightly job. Returns null for
   * a reservation that has not been checked in.
   */
  async postDueRoomCharges(propertyId: string, reservationId: string): Promise<FolioRow | null> {
    const facts = await this.reservations.stayFacts(propertyId, reservationId);
    if (facts === null || (facts.status !== 'in_house' && facts.status !== 'checked_out'))
      return null;
    const today = await this.reservations.propertyToday(propertyId);
    // The check-out date is the property's calendar date at the check-out instant, not the UTC date.
    const checkoutDate =
      facts.checked_out_at === null || facts.checked_out_at === undefined
        ? null
        : await this.reservations.propertyDateOf(propertyId, facts.checked_out_at);
    const dueBy = (businessToday: string) =>
      Object.keys(facts.nightly_rates)
        .filter((night) => night >= facts.arrival && night < facts.departure)
        .filter((night) =>
          facts.status === 'in_house'
            ? night <= businessToday
            : night === facts.arrival || (checkoutDate !== null && night < checkoutDate),
        )
        .sort();
    try {
      return await this.tx(async (tx) => {
        // The posting gate: the authoritative business date from the database, and no posting while the
        // night audit has the day frozen.
        const open = await postingGate(tx, propertyId);
        const due = dueBy(open ?? today);
        const folio = await this.openIn(tx, propertyId, facts);
        if (folio.status !== 'open') return folio;
        for (const night of due) {
          const amount = facts.nightly_rates[night] ?? '0';
          if (toScaled(amount) === 0n) continue;
          const inserted = await tx.db
            .insertInto('app.fol_posting')
            .values({
              id: uuidv7(),
              organization_id: tx.context.tenant.organizationId,
              property_id: propertyId,
              folio_id: folio.id,
              kind: 'room_charge',
              description: `Room charge ${night}`,
              amount,
              currency: folio.currency,
              business_date: night,
              source: 'automatic',
              source_ref: `room:${night}`,
              created_by: tx.context.actor.id,
            })
            .onConflict((oc) =>
              oc.columns(['organization_id', 'folio_id', 'source_ref']).doNothing(),
            )
            .returningAll()
            .executeTakeFirst();
          if (inserted !== undefined) {
            await this.recordPosting(tx, folio, inserted, PostingCreated);
            // A room night that belongs to an already closed business date is never posted silently.
            if (open !== null && night < open)
              await appendAudit(tx, FOLIO_MANIFEST, {
                table: 'late_room_charge',
                action: 'folio.room_charge.late',
                entityType: 'folio',
                entityId: folio.id,
                entityVersion: null,
                propertyId,
                changes: {
                  posting_id: { after: inserted.id },
                  night: { after: night },
                  posted_on_business_date: { after: open },
                },
              });
          }
        }
        return folio;
      });
    } catch (error) {
      // Reads (a folio view, a balance) post due nights as they go; while the day is frozen they simply
      // show the folio as it is. The worker's posting job tries again.
      if (error instanceof StateConflictError && error.code === 'frontdesk.business_day_closing')
        return this.tx(async (tx) => {
          const row = await tx.db
            .selectFrom('app.fol_folio')
            .selectAll()
            .where('organization_id', '=', tx.context.tenant.organizationId)
            .where('property_id', '=', propertyId)
            .where('reservation_id', '=', facts.id)
            .executeTakeFirst();
          return row ?? null;
        });
      throw error;
    }
  }

  /** Manual charge (folio:posting:manual) or allowance (folio:posting:adjust). Amount is positive. */
  async addPosting(
    propertyId: string,
    folioId: string,
    input: {
      kind: 'charge' | 'allowance';
      description: string;
      amount: string;
      reason: string | null;
      /**
       * The business date to post to. Absent: the open business date. An earlier (closed) date needs
       * `folio:posting:backdate` and a reason; a later date is refused (the central posting-date rule).
       */
      business_date?: string | null | undefined;
    },
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission(input.kind === 'charge' ? 'folio:posting:manual' : 'folio:posting:adjust', {
      propertyId,
    });
    if (toScaled(input.amount) <= 0n)
      throw new ValidationError([{ path: 'amount', message: 'must be positive' }]);
    if (input.kind === 'allowance' && input.reason === null)
      throw new ValidationError([{ path: 'reason', message: 'required for an allowance' }]);
    const calendarToday = await this.reservations.propertyToday(propertyId);
    return this.tx((tx) =>
      this.idempotency.run(tx, FOLIO_MANIFEST, request, async () => {
        // The posting gate: the authoritative business date from the database (never a cache), and no
        // posting while the night audit has the day frozen. Where the requested date stands is decided
        // against that date, in this transaction.
        const open = (await postingGate(tx, propertyId)) ?? calendarToday;
        let businessDate = open;
        let backdated: { entered_on: string } | null = null;
        if (input.business_date !== undefined && input.business_date !== null) {
          if (input.business_date > open)
            throw new StateConflictError('folio.posting_date_in_future');
          if (input.business_date < open) {
            requirePermission('folio:posting:backdate', { propertyId });
            if (input.reason === null || input.reason.trim().length < 3)
              throw new ValidationError([
                { path: 'reason', message: 'required for a posting to a closed business date' },
              ]);
            backdated = { entered_on: open };
          }
          businessDate = input.business_date;
        }
        const folio = await this.lockOpen(tx, propertyId, folioId);
        const posting = await this.insert(tx, folio, {
          kind: input.kind,
          description: input.description,
          amount: input.kind === 'allowance' ? `-${input.amount}` : input.amount,
          reason: input.reason,
          corrects: null,
          transferGroup: null,
          businessDate,
        });
        await this.recordPosting(tx, folio, posting, PostingCreated);
        // An authorized posting to a closed date: who (the audit actor), why, the date it was posted to
        // and the business date it was entered on stay on the trail; no original record is touched.
        if (backdated !== null)
          await appendAudit(tx, FOLIO_MANIFEST, {
            table: 'backdated_posting',
            action: 'folio.posting.backdated',
            entityType: 'folio',
            entityId: folio.id,
            entityVersion: null,
            propertyId,
            changes: {
              posting_id: { after: posting.id },
              kind: { after: posting.kind },
              amount: { after: posting.amount },
              currency: { after: posting.currency },
              posted_to_business_date: { after: posting.business_date },
              entered_on_business_date: { after: backdated.entered_on },
              reason: { after: input.reason },
            },
          });
        return { status: 201, headers: {}, body: postingView(posting, false) };
      }),
    );
  }

  /** Reverses a posting with an equal and opposite posting (never edits it). At most once. */
  async reverse(
    propertyId: string,
    folioId: string,
    postingId: string,
    reason: string,
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('folio:posting:adjust', { propertyId });
    const calendarToday = await this.reservations.propertyToday(propertyId);
    return this.tx((tx) =>
      this.idempotency.run(tx, FOLIO_MANIFEST, request, async () => {
        const businessDate = (await postingGate(tx, propertyId)) ?? calendarToday;
        const folio = await this.lockOpen(tx, propertyId, folioId);
        const original = await this.posting(tx, folio, postingId);
        if (original.kind === 'reversal' || original.kind === 'transfer_out')
          throw new StateConflictError('folio.correction_not_reversible');
        if (original.kind === 'payment' || original.kind === 'refund')
          throw new StateConflictError('folio.payment_corrected_in_m5');
        const reversal = await this.correct(() =>
          this.insert(tx, folio, {
            kind: 'reversal',
            description: `Reversal: ${original.description}`.slice(0, 200),
            amount: fromScaled(-toScaled(original.amount)),
            reason,
            corrects: original.id,
            transferGroup: null,
            businessDate,
          }),
        );
        await this.recordPosting(tx, folio, reversal, PostingReversed, original.kind);
        return { status: 201, headers: {}, body: postingView(reversal, false) };
      }),
    );
  }

  /** Moves a posting to another open folio of the property in the same currency. At most once. */
  async transfer(
    propertyId: string,
    folioId: string,
    postingId: string,
    input: { to_folio_id: string; reason: string },
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('folio:transfer', { propertyId });
    if (input.to_folio_id === folioId) throw new StateConflictError('folio.transfer_same_folio');
    const calendarToday = await this.reservations.propertyToday(propertyId);
    return this.tx((tx) =>
      this.idempotency.run(tx, FOLIO_MANIFEST, request, async () => {
        const businessDate = (await postingGate(tx, propertyId)) ?? calendarToday;
        // Lock both folios in id order (no deadlock between opposite transfers).
        const [first, second] = [folioId, input.to_folio_id].sort();
        const a = await this.lockOpen(tx, propertyId, first ?? folioId);
        const b = await this.lockOpen(tx, propertyId, second ?? input.to_folio_id);
        const source = a.id === folioId ? a : b;
        const target = a.id === folioId ? b : a;
        if (source.currency !== target.currency)
          throw new StateConflictError('folio.currency_mismatch');
        const original = await this.posting(tx, source, postingId);
        if (
          original.kind === 'reversal' ||
          original.kind === 'transfer_out' ||
          original.kind === 'payment' ||
          original.kind === 'refund'
        )
          throw new StateConflictError('folio.correction_not_transferable');
        const group = uuidv7();
        const out = await this.correct(() =>
          this.insert(tx, source, {
            kind: 'transfer_out',
            description: `Transferred: ${original.description}`.slice(0, 200),
            amount: fromScaled(-toScaled(original.amount)),
            reason: input.reason,
            corrects: original.id,
            transferGroup: group,
            businessDate,
          }),
        );
        const into = await this.insert(tx, target, {
          kind: 'transfer_in',
          description: `Transferred in: ${original.description}`.slice(0, 200),
          amount: original.amount,
          reason: input.reason,
          corrects: null,
          transferGroup: group,
          businessDate,
        });
        await this.recordPosting(tx, source, out, null);
        await this.recordPosting(tx, target, into, null);
        await publishEvent(
          tx,
          FolioTransferred,
          {
            posting_id: original.id,
            from_folio_id: source.id,
            to_folio_id: target.id,
            amount: original.amount,
          },
          { propertyId },
        );
        return { status: 201, headers: {}, body: postingView(into, false) };
      }),
    );
  }

  /** Closes a folio whose balance is zero (Q-32 conservative default). */
  close(propertyId: string, folioId: string, expectedVersion: number): Promise<FolioView> {
    requirePermission('folio:close', { propertyId });
    return this.tx(async (tx) => {
      const folio = await this.lockOpen(tx, propertyId, folioId);
      if (folio.version !== expectedVersion) throw new VersionConflictError(folio.version);
      const balance = await this.balance(tx, folio.id);
      if (toScaled(balance) !== 0n) throw new StateConflictError('folio.balance_not_zero');
      const closed = await tx.db
        .updateTable('app.fol_folio')
        .set({
          status: 'closed',
          closed_at: new Date(),
          version: folio.version + 1,
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        })
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('id', '=', folio.id)
        .where('version', '=', folio.version)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(tx, closed, 'folio.closed', { status: { before: 'open', after: 'closed' } });
      await publishEvent(
        tx,
        FolioClosed,
        { folio_id: closed.id, reservation_id: closed.reservation_id },
        { propertyId },
      );
      return this.viewIn(tx, closed);
    });
  }

  // ---------------------------------------------------------------- internal interface for M5

  /**
   * What is owed on the folio before any payment: every posting except payments and refunds (room
   * charges, charges, allowances, reversals, transfers). M5 limits payments to this amount less what
   * M5 itself has already captured or is waiting for, because payment postings arrive asynchronously.
   * No staff permission: M5 authorizes.
   */
  payableCharges(propertyId: string, folioId: string): Promise<string> {
    return this.tx(async (tx) => {
      const row = await tx.db
        .selectFrom('app.fol_posting')
        .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('amount'), eb.val('0')).as('total'))
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('folio_id', '=', folioId)
        .where('kind', 'not in', ['payment', 'refund'])
        .executeTakeFirstOrThrow();
      return fromScaled(toScaled(String(row.total)));
    });
  }

  /**
   * Postings of one business date, summed by kind, per currency (the day close's figures). No staff
   * permission: O1 authorizes.
   */
  dayTotals(
    propertyId: string,
    date: string,
  ): Promise<{ currency: string; kind: string; amount: string }[]> {
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.fol_posting')
          .select(['currency', 'kind'])
          .select((eb) => eb.fn.sum<string>('amount').as('total'))
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .where('business_date', '=', date)
          .groupBy(['currency', 'kind'])
          .limit(200)
          .execute()
      ).map((r) => ({
        currency: r.currency,
        kind: r.kind,
        amount: fromScaled(toScaled(String(r.total))),
      })),
    );
  }

  /**
   * Room nights of an in-house reservation that are due by a business date but have no posting yet
   * (read-only: the day close lists them, then posts them). No staff permission: O1 authorizes.
   */
  async unpostedRoomNights(
    propertyId: string,
    reservationId: string,
    throughDate: string,
  ): Promise<string[]> {
    const facts = await this.reservations.stayFacts(propertyId, reservationId);
    if (facts === null || facts.status !== 'in_house') return [];
    const due = Object.keys(facts.nightly_rates)
      .filter((night) => night >= facts.arrival && night < facts.departure && night <= throughDate)
      .filter((night) => toScaled(facts.nightly_rates[night] ?? '0') !== 0n);
    if (due.length === 0) return [];
    const posted = await this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.fol_posting')
          .innerJoin('app.fol_folio', (j) =>
            j
              .onRef('app.fol_folio.id', '=', 'app.fol_posting.folio_id')
              .onRef('app.fol_folio.organization_id', '=', 'app.fol_posting.organization_id'),
          )
          .select('app.fol_posting.source_ref')
          .where('app.fol_posting.organization_id', '=', tx.context.tenant.organizationId)
          .where('app.fol_folio.reservation_id', '=', reservationId)
          .where('app.fol_posting.kind', '=', 'room_charge')
          .limit(1000)
          .execute()
      ).map((r) => r.source_ref),
    );
    const have = new Set(posted);
    return due.filter((night) => !have.has(`room:${night}`)).sort();
  }

  /** The property's calendar date at an instant, for M5 to stamp its events (computed outside any transaction). */
  propertyDate(propertyId: string, instant: Date): Promise<string> {
    return this.reservations.propertyDateOf(propertyId, instant);
  }

  /** The folio facts M5 needs to take a payment (no staff permission: M5 authorizes). */
  async facts(
    propertyId: string,
    folioId: string,
  ): Promise<{
    id: string;
    reservation_id: string;
    currency: string;
    status: 'open' | 'closed';
  } | null> {
    return this.tx(async (tx) => {
      const f = await tx.db
        .selectFrom('app.fol_folio')
        .select(['id', 'reservation_id', 'currency', 'status'])
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('id', '=', folioId)
        .executeTakeFirst();
      return f ?? null;
    });
  }

  /**
   * Consumer step for payment.captured and payment.refunded (module map §6.1): a payment posting
   * (negative) or refund posting (positive), idempotent by payment or refund ID. Payment facts are
   * recorded even on a closed folio: a refund after closing must still appear.
   */
  async recordPaymentPosting(
    tx: Tx,
    p: {
      folio_id: string;
      kind: 'payment' | 'refund';
      source_id: string;
      amount: string;
      currency: string;
      description: string;
      /** The property's calendar date of the payment or refund, set by M5 when it happened. */
      business_date?: string | undefined;
      /** Event time, used only for events published before business_date existed. */
      occurred_at: string;
    },
  ): Promise<void> {
    const folio = await tx.db
      .selectFrom('app.fol_folio')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('id', '=', p.folio_id)
      .executeTakeFirst();
    if (folio === undefined) return;
    // M5 stamps the property date on the event (a module cannot open a second transaction here). The
    // posting passes the gate: it waits out a day close (the delivery is retried) and can never land on
    // a business date that has been closed, whatever the event says.
    const open = await postingGate(tx, folio.property_id);
    const businessDate = p.business_date ?? p.occurred_at.slice(0, 10);
    if (open !== null && businessDate < open)
      throw new StateConflictError('folio.posting_date_closed');
    const inserted = await tx.db
      .insertInto('app.fol_posting')
      .values({
        id: uuidv7(),
        organization_id: tx.context.tenant.organizationId,
        property_id: folio.property_id,
        folio_id: folio.id,
        kind: p.kind,
        description: p.description,
        amount: p.kind === 'payment' ? fromScaled(-toScaled(p.amount)) : p.amount,
        currency: p.currency,
        business_date: businessDate,
        source: 'automatic',
        source_ref: `${p.kind}:${p.source_id}`,
        created_by: tx.context.actor.id,
      })
      .onConflict((oc) => oc.columns(['organization_id', 'folio_id', 'source_ref']).doNothing())
      .returningAll()
      .executeTakeFirst();
    if (inserted !== undefined) await this.recordPosting(tx, folio, inserted, PostingCreated);
  }

  // ---------------------------------------------------------------- internals

  private async openIn(
    tx: Tx,
    propertyId: string,
    facts: { id: string; guest_id: string; currency: string },
  ): Promise<FolioRow> {
    const orgId = tx.context.tenant.organizationId;
    const created = await tx.db
      .insertInto('app.fol_folio')
      .values({
        id: uuidv7(),
        organization_id: orgId,
        property_id: propertyId,
        reservation_id: facts.id,
        guest_id: facts.guest_id,
        currency: facts.currency,
        status: 'open',
        created_by: tx.context.actor.id,
        updated_by: tx.context.actor.id,
      })
      .onConflict((oc) =>
        oc.columns(['organization_id', 'property_id', 'reservation_id']).doNothing(),
      )
      .returningAll()
      .executeTakeFirst();
    if (created !== undefined) {
      await this.audit(tx, created, 'folio.opened', {
        status: { after: 'open' },
        currency: { after: created.currency },
      });
      return created;
    }
    return tx.db
      .selectFrom('app.fol_folio')
      .selectAll()
      .where('organization_id', '=', orgId)
      .where('property_id', '=', propertyId)
      .where('reservation_id', '=', facts.id)
      .forUpdate()
      .executeTakeFirstOrThrow();
  }

  private async lockOpen(tx: Tx, propertyId: string, folioId: string): Promise<FolioRow> {
    const folio = await tx.db
      .selectFrom('app.fol_folio')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('id', '=', folioId)
      .forUpdate()
      .executeTakeFirst();
    if (folio === undefined) throw new NotFoundError();
    if (folio.status !== 'open') throw new StateConflictError('folio.closed');
    return folio;
  }

  private async posting(tx: Tx, folio: FolioRow, postingId: string): Promise<PostingRow> {
    const row = await tx.db
      .selectFrom('app.fol_posting')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('folio_id', '=', folio.id)
      .where('id', '=', postingId)
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundError();
    return row;
  }

  private insert(
    tx: Tx,
    folio: FolioRow,
    p: {
      kind: PostingKind;
      description: string;
      amount: string;
      reason: string | null;
      corrects: string | null;
      transferGroup: string | null;
      /** The property's calendar date (P8 time zone) the posting belongs to. */
      businessDate: string;
    },
  ): Promise<PostingRow> {
    return tx.db
      .insertInto('app.fol_posting')
      .values({
        id: uuidv7(),
        organization_id: tx.context.tenant.organizationId,
        property_id: folio.property_id,
        folio_id: folio.id,
        kind: p.kind,
        description: p.description,
        amount: p.amount,
        currency: folio.currency,
        business_date: p.businessDate,
        source: 'manual',
        corrects_posting_id: p.corrects,
        transfer_group_id: p.transferGroup,
        reason: p.reason,
        created_by: tx.context.actor.id,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** A posting is corrected (reversed or transferred) at most once: the database refuses a second. */
  private async correct(insert: () => Promise<PostingRow>): Promise<PostingRow> {
    try {
      return await insert();
    } catch (error) {
      if (isUniqueViolation(error)) throw new StateConflictError('folio.posting_already_corrected');
      throw error;
    }
  }

  private async recordPosting(
    tx: Tx,
    folio: FolioRow,
    posting: PostingRow,
    event: typeof PostingCreated | null,
    correctedKind?: string,
  ): Promise<void> {
    await appendAudit(tx, FOLIO_MANIFEST, {
      table: 'app.fol_posting',
      action: `folio.posting.${posting.kind}`,
      entityType: 'folio',
      entityId: folio.id,
      entityVersion: null,
      propertyId: folio.property_id,
      changes: {
        kind: { after: posting.kind },
        amount: { after: posting.amount },
        currency: { after: posting.currency },
        business_date: { after: posting.business_date },
        ...(posting.corrects_posting_id !== null
          ? { corrects_posting_id: { after: posting.corrects_posting_id } }
          : {}),
        ...(posting.reason !== null ? { reason: { after: posting.reason } } : {}),
      },
    });
    if (event !== null)
      await publishEvent(
        tx,
        event,
        {
          folio_id: folio.id,
          posting_id: posting.id,
          reservation_id: folio.reservation_id,
          kind: posting.kind,
          amount: posting.amount,
          currency: posting.currency,
          business_date: posting.business_date,
          ...(correctedKind !== undefined ? { corrected_kind: correctedKind } : {}),
        },
        { propertyId: folio.property_id },
      );
  }

  private audit(
    tx: Tx,
    folio: FolioRow,
    action: string,
    changes: Record<string, { before?: unknown; after?: unknown }>,
  ) {
    return appendAudit(tx, FOLIO_MANIFEST, {
      table: 'app.fol_folio',
      action,
      entityType: 'folio',
      entityId: folio.id,
      entityVersion: folio.version,
      propertyId: folio.property_id,
      changes,
    });
  }

  private async balance(tx: Tx, folioId: string): Promise<string> {
    const row = await tx.db
      .selectFrom('app.fol_posting')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('amount'), eb.val('0')).as('total'))
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('folio_id', '=', folioId)
      .executeTakeFirstOrThrow();
    return fromScaled(toScaled(String(row.total)));
  }

  private async view(propertyId: string, folioId: string): Promise<FolioView> {
    return this.tx(async (tx) => {
      const folio = await tx.db
        .selectFrom('app.fol_folio')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('id', '=', folioId)
        .executeTakeFirst();
      if (folio === undefined) throw new NotFoundError();
      return this.viewIn(tx, folio);
    });
  }

  private async viewIn(tx: Tx, folio: FolioRow): Promise<FolioView> {
    const postings = await tx.db
      .selectFrom('app.fol_posting')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('folio_id', '=', folio.id)
      .orderBy('created_at')
      .orderBy('id')
      .limit(5000)
      .execute();
    const correctedIds = new Set(
      (
        await tx.db
          .selectFrom('app.fol_posting')
          .select(['corrects_posting_id'])
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where(
            'corrects_posting_id',
            'in',
            postings.length > 0
              ? postings.map((p) => p.id)
              : ['00000000-0000-0000-0000-000000000000'],
          )
          .execute()
      ).map((r) => r.corrects_posting_id),
    );
    let charges = 0n;
    let allowances = 0n;
    let payments = 0n;
    let total = 0n;
    for (const p of postings) {
      const amount = toScaled(p.amount);
      total += amount;
      if (p.kind === 'allowance') allowances += amount;
      else if (p.kind === 'payment' || p.kind === 'refund') payments += amount;
      else charges += amount; // charges net of their reversals and transfers
    }
    return {
      id: folio.id,
      reservation_id: folio.reservation_id,
      guest_id: folio.guest_id,
      currency: folio.currency,
      status: folio.status,
      version: folio.version,
      postings: postings.map((p) => postingView(p, correctedIds.has(p.id))),
      summary: {
        charges: fromScaled(charges),
        allowances: fromScaled(allowances),
        payments: fromScaled(payments),
        balance: fromScaled(total),
      },
    };
  }

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction<FolioTables, T>(FOLIO_MANIFEST, work);
  }
}
