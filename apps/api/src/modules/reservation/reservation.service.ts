import { randomInt } from 'node:crypto';
import {
  appendAudit,
  currentContext,
  etag,
  IdempotencyKeyReuseError,
  isUniqueViolation,
  NotFoundError,
  publishEvent,
  StateConflictError,
  uuidv5,
  ValidationError,
  VersionConflictError,
  type EventContract,
  type IdempotentRequest,
  type Selectable,
  type TenantDatabase,
  type TenantTx,
  type WriteResult,
  postingGate,
} from '../../kernel/public.js';
import { TIME_ZONE, type ConfigurationService } from '../configuration/public/index.js';
import type { GuestService } from '../crm/public/index.js';
import { requirePermission } from '../iam/public/authorizer.js';
import type { HoldService, InventoryService } from '../inventory/public/index.js';
import {
  RESERVATION_MANIFEST,
  type FailureReason,
  type ReservationTables,
} from './reservation.manifest.js';
import {
  ReservationCancelled,
  ReservationCheckedIn,
  ReservationCheckedOut,
  ReservationConfirmed,
  ReservationCreated,
  ReservationFailed,
  ReservationModified,
  ReservationNoShow,
  ReservationRoomAssigned,
  type BusinessCalendar,
  type CreateReservationInput,
  type ReservationView,
} from './public/contracts.js';

type Tx = TenantTx<ReservationTables>;
type Row = Selectable<ReservationTables['app.res_reservation']>;
type Snapshot = {
  reservation_id: string;
  guest_id: string;
  property_id: string;
  arrival: string;
  departure: string;
  status: string;
  version: number;
  assigned_room_id?: string | null | undefined;
  business_date?: string | undefined;
};

/** Namespace for IDs derived from idempotency keys and hold attempts (stable across releases). */
const NAMESPACE = '6f1d1c1e-6c2b-5e5a-9d84-0f3a8e7b2b10';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** A second hold is tried once when the first expires during confirmation (§6.1). */
const MAX_CREATE_ATTEMPTS = 2;

const holdIdFor = (reservationId: string, attempt: number) =>
  uuidv5(NAMESPACE, `hold|${reservationId}|${attempt}`);
const nightsOf = (arrival: string, departure: string) =>
  Math.round(
    (Date.parse(`${departure}T00:00:00Z`) - Date.parse(`${arrival}T00:00:00Z`)) / 86_400_000,
  );
function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t < Date.parse(`${to}T00:00:00Z`); t += 86_400_000)
    out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

export const reservationView = (r: Row): ReservationView => ({
  id: r.id,
  confirmation_code: r.confirmation_code,
  property_id: r.property_id,
  guest_id: r.guest_id,
  status: r.status,
  source: r.source,
  arrival: r.arrival,
  departure: r.departure,
  nights: nightsOf(r.arrival, r.departure),
  adults: r.adults,
  children: r.children,
  room_type_id: r.room_type_id,
  rate_plan_id: r.rate_plan_id,
  currency: r.currency,
  nightly_rates: r.nightly_rates,
  total_amount: r.total_amount,
  assigned_room_id: r.assigned_room_id,
  notes: r.notes,
  failure_reason: r.failure_reason,
  checked_in_at: r.checked_in_at?.toISOString() ?? null,
  checked_out_at: r.checked_out_at?.toISOString() ?? null,
  version: r.version,
  created_at: r.created_at.toISOString(),
  updated_at: r.updated_at.toISOString(),
});
const snapshot = (r: Row): Snapshot => ({
  reservation_id: r.id,
  guest_id: r.guest_id,
  property_id: r.property_id,
  arrival: r.arrival,
  departure: r.departure,
  status: r.status,
  version: r.version,
  assigned_room_id: r.assigned_room_id,
});

export interface ReservationMismatch {
  readonly reservation_id: string;
  readonly status: string;
  readonly hold_status: string | null;
}

/**
 * B2 Reservations Engine (module map B2, §6.1; SPEC_B2 draft). The reservation process is a
 * recoverable sequence of local steps: B2's own transactions and B1's hold calls never share a
 * transaction. Invariants:
 *  - a reservation is `confirmed` only after B1 reports its hold `committed`, and the confirming
 *    update is conditional on the reservation still being pending with that exact hold;
 *  - every status change that must give inventory back records the cleanup in the same transaction
 *    as the status, so a crash never loses it (the recovery job finishes it; B1 calls are idempotent);
 *  - room assignments are unique per room and night in the database;
 *  - creation is idempotent: the reservation ID is derived from the Idempotency-Key, and the stored
 *    request fingerprint refuses the same key for a different request.
 */
export class ReservationService {
  /** The business calendar (O1's day close), set at wiring time; null until then. */
  private calendar: BusinessCalendar | null = null;

  constructor(
    private readonly db: TenantDatabase,
    private readonly inventory: InventoryService,
    private readonly holds: HoldService,
    private readonly guests: GuestService,
    private readonly configuration: ConfigurationService,
  ) {}

  // ---------------------------------------------------------------- reads

  async list(
    propertyId: string,
    filter: {
      status: string | null;
      arrival: string | null;
      departure: string | null;
      guestId: string | null;
    },
  ): Promise<ReservationView[]> {
    requirePermission('reservation:read', { propertyId });
    return this.tx(async (tx) => {
      let q = tx.db
        .selectFrom('app.res_reservation')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId);
      if (filter.status !== null) q = q.where('status', '=', filter.status as Row['status']);
      if (filter.arrival !== null) q = q.where('arrival', '=', filter.arrival);
      if (filter.departure !== null) q = q.where('departure', '=', filter.departure);
      if (filter.guestId !== null) q = q.where('guest_id', '=', filter.guestId);
      return (await q.orderBy('arrival').orderBy('confirmation_code').limit(500).execute()).map(
        reservationView,
      );
    });
  }

  async get(propertyId: string, id: string): Promise<ReservationView> {
    requirePermission('reservation:read', { propertyId });
    return reservationView(await this.tx((tx) => this.load(tx, propertyId, id)));
  }

  /** Front-desk lists (O1 views over B2, module map): arrivals and departures on a date, in-house now. */
  async frontDesk(
    propertyId: string,
    date: string | null,
  ): Promise<{
    date: string;
    arrivals: ReservationView[];
    departures: ReservationView[];
    in_house: ReservationView[];
  }> {
    requirePermission('reservation:read', { propertyId });
    const day = date ?? (await this.today(propertyId));
    return this.tx(async (tx) => {
      const base = () =>
        tx.db
          .selectFrom('app.res_reservation')
          .selectAll()
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId);
      const arrivals = await base()
        .where('arrival', '=', day)
        .where('status', 'in', ['confirmed', 'in_house', 'pending'])
        .orderBy('confirmation_code')
        .limit(500)
        .execute();
      const departures = await base()
        .where('departure', '=', day)
        .where('status', 'in', ['in_house', 'checked_out'])
        .orderBy('confirmation_code')
        .limit(500)
        .execute();
      const inHouse = await base()
        .where('status', '=', 'in_house')
        .orderBy('departure')
        .limit(1000)
        .execute();
      return {
        date: day,
        arrivals: arrivals.map(reservationView),
        departures: departures.map(reservationView),
        in_house: inHouse.map(reservationView),
      };
    });
  }

  // ---------------------------------------------------------------- create

  async create(
    propertyId: string,
    input: CreateReservationInput,
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('reservation:create', { propertyId });
    const ctx = currentContext();
    // The same caller, key and property always name the same reservation (§6.1 step 1).
    const id = uuidv5(
      NAMESPACE,
      `res|${ctx.tenant.organizationId}|${propertyId}|${ctx.actor.id}|${request.operation}|${request.key}`,
    );
    const existing = await this.tx((tx) => this.find(tx, propertyId, id));
    if (existing !== undefined) {
      if (!existing.request_fingerprint.equals(request.fingerprint))
        throw new IdempotencyKeyReuseError();
      const resumed = await this.advance(propertyId, id);
      return {
        status: 201,
        replayed: true,
        headers: { etag: etag(resumed.version) },
        body: reservationView(resumed),
      };
    }

    // Decision D-2: a past arrival is allowed only with a reason and an elevated permission.
    const propertyDate = await this.today(propertyId);
    const backdated = input.arrival < propertyDate;
    const backdatedReason = input.backdated_reason?.trim() ?? null;
    if (backdated) {
      requirePermission('reservation:create_backdated', { propertyId });
      if (backdatedReason === null || backdatedReason.length < 3)
        throw new ValidationError([
          { path: 'backdated_reason', message: 'required for an arrival before the property date' },
        ]);
    } else if (backdatedReason !== null) {
      throw new ValidationError([
        { path: 'backdated_reason', message: 'only for an arrival before the property date' },
      ]);
    }

    const guest = await this.guests.summaryOf(input.guest_id);
    if (guest === null || guest.status !== 'active')
      throw new ValidationError([{ path: 'guest_id', message: 'unknown or inactive guest' }]);
    const type = await this.inventory.roomTypeInfo(propertyId, input.room_type_id);
    if (type === null || type.status !== 'active')
      throw new ValidationError([
        { path: 'room_type_id', message: 'unknown or inactive room type' },
      ]);
    if (input.adults + input.children > type.max_occupancy)
      throw new ValidationError([
        { path: 'adults', message: `the room type sleeps at most ${type.max_occupancy}` },
      ]);
    const quote = await this.inventory.quote(propertyId, {
      arrival: input.arrival,
      departure: input.departure,
      roomTypeId: input.room_type_id,
      ratePlanId: input.rate_plan_id,
    });
    if (quote === null)
      throw new ValidationError([
        { path: 'room_type_id', message: 'unknown or inactive room type' },
      ]);
    // Restrictions and missing rates are refused before anything is recorded; availability is
    // decided by the hold itself (it can change between this quote and the hold).
    const blocking = quote.reasons.filter((r) => r !== 'no_availability');
    if (blocking.length > 0)
      throw new StateConflictError(`reservation.${blocking[0] ?? 'not_bookable'}`);
    if (quote.total_amount === null || quote.currency === null)
      throw new StateConflictError('reservation.rate_missing');
    const nightlyRates = Object.fromEntries(quote.nights.map((n) => [n.date, n.rate ?? '0']));

    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.tx(async (tx) => {
          const row = await tx.db
            .insertInto('app.res_reservation')
            .values({
              id,
              organization_id: tx.context.tenant.organizationId,
              property_id: propertyId,
              confirmation_code: confirmationCode(),
              guest_id: input.guest_id,
              status: 'pending',
              source: input.source,
              arrival: input.arrival,
              departure: input.departure,
              adults: input.adults,
              children: input.children,
              room_type_id: input.room_type_id,
              rate_plan_id: input.rate_plan_id,
              currency: quote.currency ?? '',
              nightly_rates: nightlyRates,
              total_amount: quote.total_amount ?? '0',
              notes: input.notes,
              process_step: 'hold',
              hold_attempt: 1,
              hold_id: holdIdFor(id, 1),
              request_fingerprint: request.fingerprint,
              created_by: tx.context.actor.id,
              updated_by: tx.context.actor.id,
            })
            .returningAll()
            .executeTakeFirstOrThrow();
          await this.audit(tx, row, 'reservation.created', {
            status: { after: 'pending' },
            guest_id: { after: row.guest_id },
            arrival: { after: row.arrival },
            departure: { after: row.departure },
            room_type_id: { after: row.room_type_id },
            rate_plan_id: { after: row.rate_plan_id },
            total_amount: { after: row.total_amount },
          });
          if (backdated && backdatedReason !== null)
            await appendAudit(tx, RESERVATION_MANIFEST, {
              table: 'backdated_creation',
              action: 'reservation.backdated_created',
              entityType: 'reservation',
              entityId: row.id,
              entityVersion: row.version,
              propertyId,
              changes: {
                arrival: { after: row.arrival },
                departure: { after: row.departure },
                reason: { after: backdatedReason },
                property_date: { after: propertyDate },
              },
            });
          await this.publish(tx, ReservationCreated, row);
        });
        break;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // Another request with the same key won the insert, or a confirmation code collided.
        const raced = await this.tx((tx) => this.find(tx, propertyId, id));
        if (raced !== undefined) {
          if (!raced.request_fingerprint.equals(request.fingerprint))
            throw new IdempotencyKeyReuseError();
          break;
        }
        if (attempt >= 5) throw error;
      }
    }
    const final = await this.advance(propertyId, id);
    return {
      status: 201,
      headers: { etag: etag(final.version), location: `reservations/${id}` },
      body: reservationView(final),
    };
  }

  /**
   * Moves a pending reservation forward from its recorded step (§6.1). Safe to call repeatedly and
   * concurrently: every B1 call is idempotent by hold ID and every B2 change is conditional.
   */
  async advance(propertyId: string, id: string): Promise<Row> {
    for (let guard = 0; guard < 8; guard += 1) {
      const r = await this.tx((tx) => this.load(tx, propertyId, id));
      if (r.status !== 'pending') {
        if (r.hold_cleanup !== null || r.stale_hold_id !== null)
          return this.cleanup(propertyId, id);
        return r;
      }
      if (r.process_step === 'hold') {
        const placed = await this.holds.place({
          holdId: r.hold_id,
          reservationRef: r.id,
          propertyId,
          roomTypeId: r.room_type_id,
          arrival: r.arrival,
          departure: r.departure,
          quantity: 1,
        });
        if (!placed.ok) {
          await this.fail(
            propertyId,
            r,
            placed.reason === 'room_type_inactive' ? 'room_type_inactive' : 'no_availability',
          );
          continue;
        }
        await this.step(propertyId, r, { process_step: 'commit' }, 'reservation.hold_placed');
        continue;
      }
      // process_step === 'commit'
      const committed = await this.holds.commit(propertyId, r.hold_id);
      if (committed.ok) {
        await this.tx(async (tx) => {
          // Conditional on still pending with this very hold: a hold confirms at most one reservation, once.
          const confirmed = await tx.db
            .updateTable('app.res_reservation')
            .set({
              status: 'confirmed',
              process_step: 'done',
              version: r.version + 1,
              updated_at: new Date(),
              updated_by: tx.context.actor.id,
            })
            .where('organization_id', '=', tx.context.tenant.organizationId)
            .where('id', '=', id)
            .where('status', '=', 'pending')
            .where('hold_id', '=', r.hold_id)
            .where('version', '=', r.version)
            .returningAll()
            .executeTakeFirst();
          if (confirmed === undefined) return; // someone else moved it; the loop reloads
          await this.audit(tx, confirmed, 'reservation.confirmed', {
            status: { before: 'pending', after: 'confirmed' },
          });
          await this.publish(tx, ReservationConfirmed, confirmed);
        });
        continue;
      }
      if (r.hold_attempt < MAX_CREATE_ATTEMPTS) {
        // The hold expired or was released before confirmation: one new hold (§6.1 recovery).
        await this.step(
          propertyId,
          r,
          {
            process_step: 'hold',
            hold_attempt: r.hold_attempt + 1,
            hold_id: holdIdFor(r.id, r.hold_attempt + 1),
          },
          'reservation.hold_retried',
        );
        continue;
      }
      await this.fail(propertyId, r, 'hold_expired');
    }
    return this.tx((tx) => this.load(tx, propertyId, id));
  }

  // ---------------------------------------------------------------- modify, cancel, no-show

  async modify(
    propertyId: string,
    id: string,
    expectedVersion: number,
    changes: {
      arrival?: string | undefined;
      departure?: string | undefined;
      room_type_id?: string | undefined;
      rate_plan_id?: string | undefined;
      adults?: number | undefined;
      children?: number | undefined;
      guest_id?: string | undefined;
      notes?: string | null | undefined;
    },
  ): Promise<ReservationView> {
    requirePermission('reservation:modify', { propertyId });
    const r = await this.tx((tx) => this.load(tx, propertyId, id));
    if (r.version !== expectedVersion) throw new VersionConflictError(r.version);
    if (r.status !== 'confirmed' && r.status !== 'in_house')
      throw new StateConflictError(`reservation.${r.status}`);
    const next = {
      arrival: changes.arrival ?? r.arrival,
      departure: changes.departure ?? r.departure,
      room_type_id: changes.room_type_id ?? r.room_type_id,
      rate_plan_id: changes.rate_plan_id ?? r.rate_plan_id,
      adults: changes.adults ?? r.adults,
      children: changes.children ?? r.children,
      guest_id: changes.guest_id ?? r.guest_id,
      notes: changes.notes === undefined ? r.notes : changes.notes,
    };
    // A past arrival needs the controlled creation path (decision D-2); it cannot be set by editing.
    if (next.arrival !== r.arrival && next.arrival < (await this.today(propertyId)))
      throw new StateConflictError('reservation.arrival_in_past');
    const stayChanged =
      next.arrival !== r.arrival ||
      next.departure !== r.departure ||
      next.room_type_id !== r.room_type_id ||
      next.rate_plan_id !== r.rate_plan_id;
    if (stayChanged && r.status === 'in_house')
      throw new StateConflictError('reservation.in_house_stay_change');
    if (next.guest_id !== r.guest_id) {
      const guest = await this.guests.summaryOf(next.guest_id);
      if (guest === null || guest.status !== 'active')
        throw new ValidationError([{ path: 'guest_id', message: 'unknown or inactive guest' }]);
    }
    const type = await this.inventory.roomTypeInfo(propertyId, next.room_type_id);
    if (type === null || type.status !== 'active')
      throw new ValidationError([
        { path: 'room_type_id', message: 'unknown or inactive room type' },
      ]);
    if (next.adults + next.children > type.max_occupancy)
      throw new ValidationError([
        { path: 'adults', message: `the room type sleeps at most ${type.max_occupancy}` },
      ]);

    if (!stayChanged) {
      const updated = await this.tx((tx) =>
        this.change(
          tx,
          r,
          {
            guest_id: next.guest_id,
            adults: next.adults,
            children: next.children,
            notes: next.notes,
          },
          'reservation.modified',
        ),
      );
      await this.tx((tx) => this.publish(tx, ReservationModified, updated));
      return reservationView(updated);
    }

    // A new stay: hold and commit the new inventory first; only then switch the reservation to it
    // and give the old inventory back. If anything fails, the reservation keeps its old stay.
    const quote = await this.inventory.quote(propertyId, {
      arrival: next.arrival,
      departure: next.departure,
      roomTypeId: next.room_type_id,
      ratePlanId: next.rate_plan_id,
    });
    if (quote === null)
      throw new ValidationError([{ path: 'room_type_id', message: 'unknown room type' }]);
    const blocking = quote.reasons.filter((x) => x !== 'no_availability');
    if (blocking.length > 0)
      throw new StateConflictError(`reservation.${blocking[0] ?? 'not_bookable'}`);
    const attempt = r.hold_attempt + 1;
    const newHold = holdIdFor(r.id, attempt);
    const placed = await this.holds.place({
      holdId: newHold,
      reservationRef: r.id,
      propertyId,
      roomTypeId: next.room_type_id,
      arrival: next.arrival,
      departure: next.departure,
      quantity: 1,
    });
    if (!placed.ok) throw new StateConflictError('reservation.no_availability');
    const committed = await this.holds.commit(propertyId, newHold);
    if (!committed.ok) {
      await this.holds.release(propertyId, newHold);
      throw new StateConflictError('reservation.no_availability');
    }
    let updated: Row;
    try {
      updated = await this.tx(async (tx) => {
        // A changed stay invalidates the room assignment: staff assign a room for the new stay.
        await tx.db
          .deleteFrom('app.res_room_night')
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .where('reservation_id', '=', id)
          .execute();
        const row = await this.change(
          tx,
          r,
          {
            ...next,
            assigned_room_id: null,
            nightly_rates: Object.fromEntries(quote.nights.map((n) => [n.date, n.rate ?? '0'])),
            total_amount: quote.total_amount ?? '0',
            currency: quote.currency ?? r.currency,
            hold_id: newHold,
            hold_attempt: attempt,
            stale_hold_id: r.hold_id,
          },
          'reservation.modified',
        );
        await this.publish(tx, ReservationModified, row);
        return row;
      });
    } catch (error) {
      await this.holds.returnHold(propertyId, newHold); // compensation: the new stay is not used
      throw error;
    }
    return reservationView(await this.cleanup(propertyId, updated.id));
  }

  async cancel(propertyId: string, id: string, expectedVersion: number): Promise<ReservationView> {
    requirePermission('reservation:cancel', { propertyId });
    const updated = await this.tx(async (tx) => {
      const r = await this.load(tx, propertyId, id, true);
      if (r.version !== expectedVersion) throw new VersionConflictError(r.version);
      if (r.status !== 'pending' && r.status !== 'confirmed')
        throw new StateConflictError(`reservation.${r.status}`);
      await this.freeRoom(tx, r, null);
      const row = await this.change(
        tx,
        r,
        {
          status: 'cancelled',
          process_step: 'done',
          assigned_room_id: null,
          hold_cleanup: r.status === 'pending' ? 'release' : 'return',
        },
        'reservation.cancelled',
      );
      await this.publish(tx, ReservationCancelled, row);
      return row;
    });
    return reservationView(await this.cleanup(propertyId, updated.id));
  }

  /**
   * Marks a confirmed reservation a no-show. Normally only once its arrival date has passed; the day
   * close passes the business date it is closing (`closingDate`), when an arrival of that date is one too.
   */
  async noShow(
    propertyId: string,
    id: string,
    expectedVersion: number,
    closingDate?: string,
  ): Promise<ReservationView> {
    requirePermission('reservation:stay:manage', { propertyId });
    const today = closingDate === undefined ? await this.today(propertyId) : closingDate;
    const updated = await this.tx(async (tx) => {
      const r = await this.load(tx, propertyId, id, true);
      if (r.version !== expectedVersion) throw new VersionConflictError(r.version);
      if (r.status !== 'confirmed') throw new StateConflictError(`reservation.${r.status}`);
      if (closingDate === undefined ? r.arrival >= today : r.arrival > today)
        throw new StateConflictError('reservation.arrival_not_passed');
      await this.freeRoom(tx, r, null);
      const row = await this.change(
        tx,
        r,
        { status: 'no_show', assigned_room_id: null, hold_cleanup: 'return' },
        'reservation.no_show',
      );
      await this.publish(tx, ReservationNoShow, row);
      return row;
    });
    return reservationView(await this.cleanup(propertyId, updated.id));
  }

  // ---------------------------------------------------------------- stay: room, check-in, check-out

  async assignRoom(
    propertyId: string,
    id: string,
    expectedVersion: number,
    roomId: string,
  ): Promise<ReservationView> {
    requirePermission('reservation:stay:manage', { propertyId });
    const room = await this.inventory.roomInfo(propertyId, roomId);
    const today = await this.today(propertyId);
    const updated = await this.tx(async (tx) => {
      const r = await this.load(tx, propertyId, id, true);
      if (r.version !== expectedVersion) throw new VersionConflictError(r.version);
      if (r.status !== 'confirmed' && r.status !== 'in_house')
        throw new StateConflictError(`reservation.${r.status}`);
      if (room === null || room.status !== 'active')
        throw new ValidationError([{ path: 'room_id', message: 'unknown or inactive room' }]);
      if (room.room_type_id !== r.room_type_id)
        throw new StateConflictError('reservation.room_type_mismatch');
      await this.freeRoom(tx, r, null);
      const from = r.status === 'in_house' && today > r.arrival ? today : r.arrival;
      const nights = datesBetween(from, r.departure);
      try {
        if (nights.length > 0)
          await tx.db
            .insertInto('app.res_room_night')
            .values(
              nights.map((stay_date) => ({
                organization_id: tx.context.tenant.organizationId,
                property_id: propertyId,
                room_id: roomId,
                stay_date,
                reservation_id: id,
              })),
            )
            .execute();
      } catch (error) {
        if (isUniqueViolation(error)) throw new StateConflictError('reservation.room_unavailable');
        throw error;
      }
      const row = await this.change(
        tx,
        r,
        { assigned_room_id: roomId },
        'reservation.room_assigned',
      );
      await this.publish(tx, ReservationRoomAssigned, row);
      return row;
    });
    return reservationView(updated);
  }

  /** Rooms of the reservation's type that are free for every remaining night of its stay. */
  async availableRooms(propertyId: string, id: string): Promise<{ id: string; number: string }[]> {
    requirePermission('reservation:read', { propertyId });
    const today = await this.today(propertyId);
    const r = await this.tx((tx) => this.load(tx, propertyId, id));
    const rooms = await this.inventory.activeRoomsOfType(propertyId, r.room_type_id);
    const from = r.status === 'in_house' && today > r.arrival ? today : r.arrival;
    const nights = datesBetween(from, r.departure);
    if (rooms.length === 0 || nights.length === 0) return [];
    const taken = await this.tx((tx) =>
      tx.db
        .selectFrom('app.res_room_night')
        .select(['room_id'])
        .distinct()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where(
          'room_id',
          'in',
          rooms.map((room) => room.id),
        )
        .where('stay_date', 'in', nights)
        .where('reservation_id', '<>', id)
        .execute(),
    );
    const busy = new Set(taken.map((t) => t.room_id));
    return rooms
      .filter((room) => !busy.has(room.id))
      .map((room) => ({ id: room.id, number: room.number }));
  }

  async checkIn(propertyId: string, id: string, expectedVersion: number): Promise<ReservationView> {
    requirePermission('reservation:stay:manage', { propertyId });
    const cachedToday = await this.today(propertyId);
    return reservationView(
      await this.tx(async (tx) => {
        // The posting gate: the business date from the database (not the cache), and no check-in while
        // the night audit has the day frozen (it opens the folio and its room charge).
        const today = (await postingGate(tx, propertyId)) ?? cachedToday;
        const r = await this.load(tx, propertyId, id, true);
        if (r.version !== expectedVersion) throw new VersionConflictError(r.version);
        if (r.status !== 'confirmed') throw new StateConflictError(`reservation.${r.status}`);
        if (r.assigned_room_id === null)
          throw new StateConflictError('reservation.room_not_assigned');
        if (r.arrival > today) throw new StateConflictError('reservation.arrival_in_future');
        if (r.departure <= today) throw new StateConflictError('reservation.departure_passed');
        const row = await this.change(
          tx,
          r,
          { status: 'in_house', checked_in_at: new Date() },
          'reservation.checked_in',
        );
        await this.publish(tx, ReservationCheckedIn, row);
        return row;
      }),
    );
  }

  /** Check-out. The folio balance check belongs to F1 (Q-32) and is not applied yet. */
  async checkOut(
    propertyId: string,
    id: string,
    expectedVersion: number,
  ): Promise<ReservationView> {
    requirePermission('reservation:stay:manage', { propertyId });
    const cachedToday = await this.today(propertyId);
    return reservationView(
      await this.tx(async (tx) => {
        const today = (await postingGate(tx, propertyId)) ?? cachedToday;
        const r = await this.load(tx, propertyId, id, true);
        if (r.version !== expectedVersion) throw new VersionConflictError(r.version);
        if (r.status !== 'in_house') throw new StateConflictError(`reservation.${r.status}`);
        await this.freeRoom(tx, r, today); // the room is free from today for other reservations
        const row = await this.change(
          tx,
          r,
          { status: 'checked_out', checked_out_at: new Date() },
          'reservation.checked_out',
        );
        await this.publish(tx, ReservationCheckedOut, row, today);
        return row;
      }),
    );
  }

  // ---------------------------------------------------------------- internal interface for F1

  /** Stay and price facts F1 needs to open a folio and post room charges (no staff permission). */
  async stayFacts(
    propertyId: string,
    id: string,
  ): Promise<{
    id: string;
    guest_id: string;
    status: string;
    arrival: string;
    departure: string;
    currency: string;
    nightly_rates: Readonly<Record<string, string>>;
    checked_out_at: Date | null;
  } | null> {
    const r = await this.tx((tx) => this.find(tx, propertyId, id));
    return r === undefined
      ? null
      : {
          id: r.id,
          guest_id: r.guest_id,
          status: r.status,
          arrival: r.arrival,
          departure: r.departure,
          currency: r.currency,
          nightly_rates: r.nightly_rates,
          checked_out_at: r.checked_out_at,
        };
  }

  /**
   * Whether a room is assigned to a stay that is confirmed or in house and has not ended. B1 asks
   * (through the API layer) before a room is taken out of the inventory or moved to another type.
   * No staff permission: the caller authorizes.
   */
  async roomInUse(propertyId: string, roomId: string): Promise<boolean> {
    const today = await this.today(propertyId);
    return this.tx(async (tx) => {
      const row = await tx.db
        .selectFrom('app.res_reservation')
        .select('id')
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('assigned_room_id', '=', roomId)
        .where('status', 'in', ['confirmed', 'in_house'])
        .where('departure', '>', today)
        .limit(1)
        .executeTakeFirst();
      return row !== undefined;
    });
  }

  /** Reservations whose room nights may still need posting: in house, or checked out recently. */
  chargeableReservations(propertyId: string): Promise<string[]> {
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.res_reservation')
          .select(['id'])
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .where((eb) =>
            eb.or([
              eb('status', '=', 'in_house'),
              eb.and([
                eb('status', '=', 'checked_out'),
                eb('checked_out_at', '>', new Date(Date.now() - 2 * 86_400_000)),
              ]),
            ]),
          )
          .limit(5000)
          .execute()
      ).map((r) => r.id),
    );
  }

  /** The property's calendar date (P8 time zone; UTC when none is configured). */
  /** Internal interface for O2: in-house reservations and their assigned rooms. */
  inHouseRooms(propertyId: string): Promise<{ reservation_id: string; room_id: string }[]> {
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.res_reservation')
          .select(['id', 'assigned_room_id'])
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .where('status', '=', 'in_house')
          .where('assigned_room_id', 'is not', null)
          .limit(5000)
          .execute()
      ).map((r) => ({ reservation_id: r.id, room_id: r.assigned_room_id ?? '' })),
    );
  }

  propertyToday(propertyId: string): Promise<string> {
    return this.today(propertyId);
  }

  /** The property's business date at an instant, for postings and stay facts. */
  propertyDateOf(propertyId: string, instant: Date): Promise<string> {
    return this.today(propertyId, instant);
  }

  /** The calendar date today in the property's time zone, whatever the business date is (for the day close). */
  propertyCalendarToday(propertyId: string): Promise<string> {
    return this.calendarDate(propertyId, new Date());
  }

  async propertyTimeZone(propertyId: string): Promise<string> {
    const zone = (await this.configuration.resolve(propertyId)).settings[TIME_ZONE.key]?.value;
    return typeof zone === 'string' ? zone : 'UTC';
  }

  /**
   * Where a posting date stands against the property's business date (the central posting-date rule used
   * by F1): `current` is the open business date, `closed` any earlier date (that day was closed by the
   * night audit, or has passed on the calendar of a property that has not closed a day yet), `future`
   * any later date.
   */
  async classifyPostingDate(
    propertyId: string,
    date: string,
  ): Promise<{ businessDate: string; position: 'current' | 'closed' | 'future' }> {
    const businessDate = await this.today(propertyId);
    return {
      businessDate,
      position: date === businessDate ? 'current' : date < businessDate ? 'closed' : 'future',
    };
  }

  /** Gives B2 the property's business calendar (wiring only; see BusinessCalendar). */
  useCalendar(calendar: BusinessCalendar): void {
    this.calendar = calendar;
  }

  /**
   * Maps instants to business dates in memory: the business days overlapping a window, with the
   * calendar date as the answer for an instant no business day covers.
   */
  async dateResolver(propertyId: string, from: Date, to: Date): Promise<(instant: Date) => string> {
    const zone = await this.propertyTimeZone(propertyId);
    const calendarDay = (instant: Date) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(instant);
    const days = this.calendar === null ? [] : await this.calendar.days(propertyId, from, to);
    return (instant) => {
      const t = instant.getTime();
      const hit = days.find((d) => d.from.getTime() <= t && (d.to === null || t < d.to.getTime()));
      return hit?.date ?? calendarDay(instant);
    };
  }

  /** Confirmed reservations still waiting to arrive on or before a date (the day close's blockers). */
  async pendingArrivals(propertyId: string, upTo: string): Promise<ReservationView[]> {
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.res_reservation')
          .selectAll()
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .where('status', '=', 'confirmed')
          .where('arrival', '<=', upTo)
          .orderBy('arrival')
          .orderBy('confirmation_code')
          .limit(1000)
          .execute()
      ).map(reservationView),
    );
  }

  // ---------------------------------------------------------------- jobs and consumers

  /** Recovery job step: resumes a pending reservation or finishes pending inventory cleanup. */
  async recover(propertyId: string, id: string): Promise<string> {
    const r = await this.advance(propertyId, id);
    return r.status;
  }

  /**
   * Reconciliation (§6.1): every confirmed or in-house reservation must hold a committed B1 hold;
   * every closed reservation must not. Mismatches are reported, never silently corrected.
   */
  async reconcile(propertyId: string): Promise<ReservationMismatch[]> {
    const rows = await this.tx((tx) =>
      tx.db
        .selectFrom('app.res_reservation')
        .select(['id', 'status', 'hold_id', 'hold_cleanup'])
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('status', 'in', ['confirmed', 'in_house', 'cancelled', 'no_show', 'failed'])
        .where('hold_cleanup', 'is', null)
        .orderBy('updated_at', 'desc')
        .limit(2000)
        .execute(),
    );
    const mismatches: ReservationMismatch[] = [];
    for (const r of rows) {
      const hold = await this.holds.get(propertyId, r.hold_id);
      const active = r.status === 'confirmed' || r.status === 'in_house';
      const ok = active
        ? hold?.status === 'committed'
        : hold === null || !['held', 'committed'].includes(hold.status);
      if (!ok)
        mismatches.push({
          reservation_id: r.id,
          status: r.status,
          hold_status: hold?.status ?? null,
        });
    }
    return mismatches;
  }

  /** Consumer step for crm.guest.merged (module map B2 "Consumes"): reservations follow the survivor. */
  async followGuestMerge(tx: Tx, mergedId: string, survivorId: string): Promise<number> {
    const rows = await tx.db
      .selectFrom('app.res_reservation')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('guest_id', '=', mergedId)
      .forUpdate()
      .execute();
    for (const r of rows)
      await this.change(tx, r, { guest_id: survivorId }, 'reservation.guest_merged');
    return rows.length;
  }

  // ---------------------------------------------------------------- internals

  /** Gives inventory back for closed reservations and stale holds of changed stays; idempotent. */
  private async cleanup(propertyId: string, id: string): Promise<Row> {
    let r = await this.tx((tx) => this.load(tx, propertyId, id));
    if (r.hold_cleanup !== null) {
      const result =
        r.hold_cleanup === 'release'
          ? await this.holds.release(propertyId, r.hold_id)
          : await this.holds.returnHold(propertyId, r.hold_id);
      // A hold that was never placed, or already gone, needs nothing more.
      const done =
        result.ok ||
        result.reason === 'hold_not_found' ||
        result.status === 'expired' ||
        result.status === 'released' ||
        result.status === 'returned';
      if (done)
        r = await this.tx(async (tx) =>
          this.change(
            tx,
            await this.load(tx, propertyId, id, true),
            { hold_cleanup: null },
            'reservation.inventory_released',
          ),
        );
    }
    if (r.stale_hold_id !== null) {
      const stale = r.stale_hold_id;
      const result = await this.holds.returnHold(propertyId, stale);
      if (result.ok || result.reason === 'hold_not_found')
        r = await this.tx(async (tx) => {
          const current = await this.load(tx, propertyId, id, true);
          return current.stale_hold_id === stale
            ? this.change(
                tx,
                current,
                { stale_hold_id: null },
                'reservation.previous_stay_released',
              )
            : current;
        });
    }
    return r;
  }

  private async fail(propertyId: string, r: Row, reason: FailureReason): Promise<void> {
    await this.tx(async (tx) => {
      const current = await this.load(tx, propertyId, r.id, true);
      if (current.status !== 'pending' || current.version !== r.version) return;
      const row = await this.change(
        tx,
        current,
        { status: 'failed', failure_reason: reason, process_step: 'done', hold_cleanup: 'release' },
        'reservation.failed',
      );
      await this.publish(tx, ReservationFailed, row);
    });
  }

  private async step(
    propertyId: string,
    r: Row,
    values: Partial<Pick<Row, 'process_step' | 'hold_attempt' | 'hold_id'>>,
    action: string,
  ): Promise<void> {
    await this.tx(async (tx) => {
      const current = await this.load(tx, propertyId, r.id, true);
      if (current.status !== 'pending' || current.version !== r.version) return; // another worker moved it
      await this.change(tx, current, values, action);
    });
  }

  /** The single write path: version-checked update, audited with the new version. */
  private async change(
    tx: Tx,
    current: Row,
    values: Record<string, unknown>,
    action: string,
  ): Promise<Row> {
    const updated = await tx.db
      .updateTable('app.res_reservation')
      .set({
        ...values,
        version: current.version + 1,
        updated_at: new Date(),
        updated_by: tx.context.actor.id,
      })
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('id', '=', current.id)
      .where('version', '=', current.version)
      .returningAll()
      .executeTakeFirst();
    if (updated === undefined) throw new VersionConflictError();
    const diff: Record<string, { before: unknown; after: unknown }> = {};
    for (const [key, value] of Object.entries(values)) {
      const before = current[key as keyof Row];
      const after = updated[key as keyof Row];
      if (JSON.stringify(before) !== JSON.stringify(after))
        diff[key] = { before, after: after ?? value };
    }
    if (Object.keys(diff).length === 0)
      diff.status = { before: current.status, after: updated.status };
    await this.audit(tx, updated, action, diff);
    return updated;
  }

  /** Removes room nights of a reservation (all, or from a date on). */
  private async freeRoom(tx: Tx, r: Row, fromDate: string | null): Promise<void> {
    let q = tx.db
      .deleteFrom('app.res_room_night')
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', r.property_id)
      .where('reservation_id', '=', r.id);
    if (fromDate !== null) q = q.where('stay_date', '>=', fromDate);
    await q.execute();
  }

  private audit(
    tx: Tx,
    r: Row,
    action: string,
    changes: Record<string, { before?: unknown; after?: unknown }>,
  ): Promise<string> {
    return appendAudit(tx, RESERVATION_MANIFEST, {
      table: 'app.res_reservation',
      action,
      entityType: 'reservation',
      entityId: r.id,
      entityVersion: r.version,
      propertyId: r.property_id,
      changes,
    });
  }

  private async publish(
    tx: Tx,
    contract: EventContract<Snapshot>,
    r: Row,
    businessDate?: string,
  ): Promise<void> {
    const payload =
      businessDate === undefined ? snapshot(r) : { ...snapshot(r), business_date: businessDate };
    await publishEvent(tx, contract, payload, { propertyId: r.property_id });
  }

  private async load(tx: Tx, propertyId: string, id: string, lock = false): Promise<Row> {
    let q = tx.db
      .selectFrom('app.res_reservation')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('id', '=', id);
    if (lock) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (row === undefined) throw new NotFoundError();
    return row;
  }

  private find(tx: Tx, propertyId: string, id: string): Promise<Row | undefined> {
    return tx.db
      .selectFrom('app.res_reservation')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('id', '=', id)
      .executeTakeFirst();
  }

  /**
   * The property's business date (TQ-04): the open business day once the property has one, otherwise
   * its calendar date. With an instant, the business date that was open at that instant. Never call
   * this inside a tenant transaction (it may read the business-day record).
   */
  private async today(propertyId: string, instant?: Date): Promise<string> {
    const found =
      this.calendar === null
        ? null
        : instant === undefined
          ? await this.calendar.currentDate(propertyId)
          : await this.calendar.dateAt(propertyId, instant);
    return found ?? (await this.calendarDate(propertyId, instant ?? new Date()));
  }

  /** The calendar date at an instant in the property's time zone (P8; UTC when none is configured). */
  private async calendarDate(propertyId: string, instant: Date): Promise<string> {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: await this.propertyTimeZone(propertyId),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(instant);
  }

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction<ReservationTables, T>(RESERVATION_MANIFEST, work);
  }
}

function confirmationCode(): string {
  let code = '';
  for (let i = 0; i < 8; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}
