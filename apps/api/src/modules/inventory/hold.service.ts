import {
  appendAudit,
  publishEvent,
  type Selectable,
  type TenantDatabase,
  type TenantTx,
} from '../../kernel/public.js';
import type { ConfigurationService } from '../configuration/public/index.js';
import { INVENTORY_MANIFEST, type HoldStatus, type InventoryTables } from './inventory.manifest.js';
import { countActiveRooms, ensureAllocations, lockAllocations } from './inventory.service.js';
import {
  AvailabilityChanged,
  HOLD_TTL_SECONDS,
  HoldCommitted,
  HoldExpired,
  HoldPlaced,
  HoldReleased,
  HoldReturned,
  type HoldRequest,
  type HoldView,
} from './public/contracts.js';
import { nightsBetween, validateStay } from './stay-dates.js';

type Tx = TenantTx<InventoryTables>;
type HoldRow = Selectable<InventoryTables['app.inv_hold']>;

export type PlaceResult =
  | { readonly ok: true; readonly hold: HoldView }
  | { readonly ok: false; readonly reason: 'no_availability' | 'room_type_inactive' };
/** `hold_not_active` carries the hold's actual state (§6.1). */
export type TransitionResult =
  | { readonly ok: true; readonly hold: HoldView }
  | {
      readonly ok: false;
      readonly reason: 'hold_not_active' | 'hold_not_found';
      readonly status: HoldStatus | null;
    };

export interface ReconciliationMismatch {
  readonly room_type_id: string;
  readonly stay_date: string;
  readonly recorded_held: number;
  readonly holds_total: number;
}

const view = (h: HoldRow): HoldView => ({
  id: h.id,
  reservation_ref: h.reservation_ref,
  room_type_id: h.room_type_id,
  arrival: h.arrival,
  departure: h.departure,
  quantity: h.quantity,
  status: h.status,
  expires_at: h.expires_at.toISOString(),
});

/**
 * B1 inventory holds (module map §6.1 hold state machine, SPEC_B1 §4):
 *
 *   held ──commit──▶ committed ──return──▶ returned
 *   held ──release─▶ released
 *   held ──expiry──▶ expired
 *
 * Every transition is one conditional UPDATE on the hold's expected state, in B1's own transaction,
 * together with the nightly counter change, so a hold leaves `held` exactly once and inventory is
 * never double-counted. Holds are B1's internal interface for B2 (no HTTP route): the calling
 * module authorizes the business action (for example `reservation:create`); B1 enforces the
 * tenant, the inventory invariant and the state machine.
 */
export class HoldService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly configuration: ConfigurationService,
  ) {}

  /** Idempotent by hold ID: the same request returns the same hold; different parameters are refused. */
  async place(request: HoldRequest): Promise<PlaceResult> {
    const nights = validateStay(request.arrival, request.departure);
    if (!Number.isInteger(request.quantity) || request.quantity < 1 || request.quantity > 50)
      throw new RangeError('quantity must be 1-50');
    const ttl = await this.ttlSeconds(request.propertyId);
    return this.tx(async (tx) => {
      const existing = await this.find(tx, request.holdId);
      if (existing !== undefined) {
        const same =
          existing.reservation_ref === request.reservationRef &&
          existing.property_id === request.propertyId &&
          existing.room_type_id === request.roomTypeId &&
          existing.arrival === request.arrival &&
          existing.departure === request.departure &&
          existing.quantity === request.quantity;
        if (!same) throw new HoldIdReuseError();
        return { ok: true, hold: view(existing) };
      }
      const type = await tx.db
        .selectFrom('app.inv_room_type')
        .select(['status'])
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', request.propertyId)
        .where('id', '=', request.roomTypeId)
        .executeTakeFirst();
      if (type === undefined || type.status !== 'active')
        return { ok: false, reason: 'room_type_inactive' };
      const activeRooms = await countActiveRooms(tx, request.propertyId, request.roomTypeId);
      await ensureAllocations(tx, request.propertyId, request.roomTypeId, nights);
      const rows = await lockAllocations(tx, request.propertyId, request.roomTypeId, nights);
      if (
        rows.length !== nights.length ||
        rows.some((r) => r.held + request.quantity > (r.total_override ?? activeRooms))
      ) {
        return { ok: false, reason: 'no_availability' };
      }
      await this.adjust(tx, request.propertyId, request.roomTypeId, nights, request.quantity);
      const row = await tx.db
        .insertInto('app.inv_hold')
        .values({
          id: request.holdId,
          organization_id: tx.context.tenant.organizationId,
          property_id: request.propertyId,
          reservation_ref: request.reservationRef,
          room_type_id: request.roomTypeId,
          arrival: request.arrival,
          departure: request.departure,
          quantity: request.quantity,
          status: 'held',
          expires_at: new Date(Date.now() + ttl * 1000),
          created_by: tx.context.actor.id,
          updated_by: tx.context.actor.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.record(tx, row, 'inventory.hold.placed', null);
      return { ok: true, hold: view(row) };
    });
  }

  /** Commit: only a `held`, unexpired hold (database clock). A commit after expires_at expires it. */
  commit(propertyId: string, holdId: string): Promise<TransitionResult> {
    return this.tx(async (tx) => {
      const committed = await tx.db
        .updateTable('app.inv_hold')
        .set((eb) => ({
          status: 'committed',
          version: eb('version', '+', 1),
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        }))
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('id', '=', holdId)
        .where('status', '=', 'held')
        .where((eb) => eb('expires_at', '>', eb.fn<Date>('now')))
        .returningAll()
        .executeTakeFirst();
      if (committed !== undefined) {
        await this.record(tx, committed, 'inventory.hold.committed', 'held');
        return { ok: true, hold: view(committed) };
      }
      const current = await this.find(tx, holdId, propertyId);
      if (current === undefined) return { ok: false, reason: 'hold_not_found', status: null };
      if (current.status === 'committed') return { ok: true, hold: view(current) };
      if (current.status === 'held') {
        // Past expires_at but the job has not run yet: expire it now (same conditional update).
        const expired = await this.expireIn(tx, current.id);
        return { ok: false, reason: 'hold_not_active', status: expired?.status ?? 'expired' };
      }
      return { ok: false, reason: 'hold_not_active', status: current.status };
    });
  }

  /** Release a pending hold (the reservation failed before confirmation). Idempotent. */
  release(propertyId: string, holdId: string): Promise<TransitionResult> {
    return this.tx(async (tx) => {
      const released = await this.transition(tx, propertyId, holdId, 'held', 'released');
      if (released !== undefined) return { ok: true, hold: view(released) };
      const current = await this.find(tx, holdId, propertyId);
      if (current === undefined) return { ok: false, reason: 'hold_not_found', status: null };
      if (current.status === 'released' || current.status === 'expired')
        return { ok: true, hold: view(current) };
      return { ok: false, reason: 'hold_not_active', status: current.status };
    });
  }

  /** Return a committed hold (a confirmed reservation was cancelled or modified). Idempotent. */
  returnHold(propertyId: string, holdId: string): Promise<TransitionResult> {
    return this.tx(async (tx) => {
      const returned = await this.transition(tx, propertyId, holdId, 'committed', 'returned');
      if (returned !== undefined) return { ok: true, hold: view(returned) };
      const current = await this.find(tx, holdId, propertyId);
      if (current === undefined) return { ok: false, reason: 'hold_not_found', status: null };
      if (current.status === 'returned') return { ok: true, hold: view(current) };
      return { ok: false, reason: 'hold_not_active', status: current.status };
    });
  }

  get(propertyId: string, holdId: string): Promise<HoldView | null> {
    return this.tx(async (tx) => {
      const row = await this.find(tx, holdId, propertyId);
      return row === undefined ? null : view(row);
    });
  }

  /** Holds recorded for a reservation reference (B2 recovery and reconciliation). */
  forReservation(reservationRef: string): Promise<HoldView[]> {
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.inv_hold')
          .selectAll()
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('reservation_ref', '=', reservationRef)
          .orderBy('created_at')
          .execute()
      ).map(view),
    );
  }

  /** Expiry job step: expires one due hold, if it is still held and past expires_at. */
  expire(holdId: string): Promise<boolean> {
    return this.tx(async (tx) => (await this.expireIn(tx, holdId)) !== undefined);
  }

  /**
   * Reconciliation (SPEC_B1 §8): every night's recorded `held` must equal the rooms in held and
   * committed holds covering that night. A mismatch is reported, never silently corrected (§6.1).
   */
  reconcile(propertyId: string, fromDate: string): Promise<ReconciliationMismatch[]> {
    return this.tx(async (tx) => {
      const organizationId = tx.context.tenant.organizationId;
      const allocations = await tx.db
        .selectFrom('app.inv_allocation')
        .select(['room_type_id', 'stay_date', 'held'])
        .where('organization_id', '=', organizationId)
        .where('property_id', '=', propertyId)
        .where('stay_date', '>=', fromDate)
        .limit(200_000)
        .execute();
      const holds = await tx.db
        .selectFrom('app.inv_hold')
        .select(['room_type_id', 'arrival', 'departure', 'quantity'])
        .where('organization_id', '=', organizationId)
        .where('property_id', '=', propertyId)
        .where('status', 'in', ['held', 'committed'])
        .where('departure', '>', fromDate)
        .limit(200_000)
        .execute();
      const expected = new Map<string, number>();
      for (const h of holds) {
        for (const night of nightsBetween(h.arrival, h.departure, 366)) {
          if (night < fromDate) continue;
          const key = `${h.room_type_id}|${night}`;
          expected.set(key, (expected.get(key) ?? 0) + h.quantity);
        }
      }
      const mismatches: ReconciliationMismatch[] = [];
      const seen = new Set<string>();
      for (const a of allocations) {
        const key = `${a.room_type_id}|${a.stay_date}`;
        seen.add(key);
        const want = expected.get(key) ?? 0;
        if (want !== a.held)
          mismatches.push({
            room_type_id: a.room_type_id,
            stay_date: a.stay_date,
            recorded_held: a.held,
            holds_total: want,
          });
      }
      for (const [key, want] of expected) {
        if (seen.has(key)) continue;
        const [roomTypeId = '', stayDate = ''] = key.split('|');
        mismatches.push({
          room_type_id: roomTypeId,
          stay_date: stayDate,
          recorded_held: 0,
          holds_total: want,
        });
      }
      return mismatches;
    });
  }

  // ---------------------------------------------------------------- internals

  private async expireIn(tx: Tx, holdId: string): Promise<HoldRow | undefined> {
    const expired = await tx.db
      .updateTable('app.inv_hold')
      .set((eb) => ({
        status: 'expired',
        version: eb('version', '+', 1),
        updated_at: new Date(),
        updated_by: tx.context.actor.id,
      }))
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('id', '=', holdId)
      .where('status', '=', 'held')
      .where((eb) => eb('expires_at', '<=', eb.fn<Date>('now')))
      .returningAll()
      .executeTakeFirst();
    if (expired === undefined) return undefined;
    await this.giveBack(tx, expired);
    await this.record(tx, expired, 'inventory.hold.expired', 'held');
    return expired;
  }

  private async transition(
    tx: Tx,
    propertyId: string,
    holdId: string,
    from: 'held' | 'committed',
    to: 'released' | 'returned',
  ): Promise<HoldRow | undefined> {
    const row = await tx.db
      .updateTable('app.inv_hold')
      .set((eb) => ({
        status: to,
        version: eb('version', '+', 1),
        updated_at: new Date(),
        updated_by: tx.context.actor.id,
      }))
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('id', '=', holdId)
      .where('status', '=', from)
      .returningAll()
      .executeTakeFirst();
    if (row === undefined) return undefined;
    await this.giveBack(tx, row);
    await this.record(
      tx,
      row,
      to === 'released' ? 'inventory.hold.released' : 'inventory.hold.returned',
      from,
    );
    return row;
  }

  /** Puts the hold's rooms back, in the same transaction as its state change. */
  private async giveBack(tx: Tx, hold: HoldRow): Promise<void> {
    const nights = nightsBetween(hold.arrival, hold.departure, 366);
    await lockAllocations(tx, hold.property_id, hold.room_type_id, nights);
    await this.adjust(tx, hold.property_id, hold.room_type_id, nights, -hold.quantity);
  }

  private async adjust(
    tx: Tx,
    propertyId: string,
    roomTypeId: string,
    nights: readonly string[],
    delta: number,
  ) {
    await tx.db
      .updateTable('app.inv_allocation')
      .set((eb) => ({
        held: eb('held', '+', delta),
        version: eb('version', '+', 1),
        updated_at: new Date(),
        updated_by: tx.context.actor.id,
      }))
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('room_type_id', '=', roomTypeId)
      .where('stay_date', 'in', [...nights])
      .execute();
  }

  private async record(
    tx: Tx,
    hold: HoldRow,
    action: string,
    before: HoldStatus | null,
  ): Promise<void> {
    await appendAudit(tx, INVENTORY_MANIFEST, {
      table: 'app.inv_hold',
      action,
      entityType: 'inventory_hold',
      entityId: hold.id,
      entityVersion: hold.version,
      propertyId: hold.property_id,
      changes: {
        status: { before, after: hold.status },
        ...(before === null
          ? {
              reservation_ref: { after: hold.reservation_ref },
              room_type_id: { after: hold.room_type_id },
              arrival: { after: hold.arrival },
              departure: { after: hold.departure },
              quantity: { after: hold.quantity },
            }
          : {}),
      },
    });
    const payload = {
      hold_id: hold.id,
      reservation_ref: hold.reservation_ref,
      room_type_id: hold.room_type_id,
      arrival: hold.arrival,
      departure: hold.departure,
      quantity: hold.quantity,
    };
    const options = { propertyId: hold.property_id };
    const contract = {
      held: HoldPlaced,
      committed: HoldCommitted,
      released: HoldReleased,
      expired: HoldExpired,
      returned: HoldReturned,
    }[hold.status];
    await publishEvent(tx, contract, payload, options);
    if (hold.status !== 'committed') {
      await publishEvent(
        tx,
        AvailabilityChanged,
        { room_type_id: hold.room_type_id, from: hold.arrival, to: hold.departure },
        options,
      );
    }
  }

  private find(tx: Tx, holdId: string, propertyId?: string): Promise<HoldRow | undefined> {
    let query = tx.db
      .selectFrom('app.inv_hold')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('id', '=', holdId);
    if (propertyId !== undefined) query = query.where('property_id', '=', propertyId);
    return query.executeTakeFirst();
  }

  private async ttlSeconds(propertyId: string): Promise<number> {
    const resolved = await this.configuration.resolve(propertyId);
    const value = resolved.settings[HOLD_TTL_SECONDS.key]?.value;
    return typeof value === 'number' ? value : (HOLD_TTL_SECONDS.defaultValue ?? 900);
  }

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction<InventoryTables, T>(INVENTORY_MANIFEST, work);
  }
}

export class HoldIdReuseError extends Error {
  constructor() {
    super('hold ID reused with different parameters');
    this.name = 'HoldIdReuseError';
  }
}
