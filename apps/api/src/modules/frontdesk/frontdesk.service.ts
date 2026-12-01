import {
  appendAudit,
  publishEvent,
  requestFingerprint,
  StateConflictError,
  uuidv7,
  ValidationError,
  VersionConflictError,
  type IdempotentRequest,
  type Selectable,
  type TenantDatabase,
  type TenantTx,
} from '../../kernel/public.js';
import type { GuestInput, GuestService } from '../crm/public/index.js';
import type { FolioService } from '../folio/public/index.js';
import type { HousekeepingService } from '../housekeeping/public/index.js';
import { requirePermission } from '../iam/public/authorizer.js';
import type { InventoryService } from '../inventory/public/index.js';
import type { ReservationService, ReservationView } from '../reservation/public/index.js';
import {
  FRONTDESK_MANIFEST,
  type ExceptionKind,
  type FrontDeskTables,
  type IdDocumentType,
} from './frontdesk.manifest.js';
import {
  ExceptionRecorded,
  RegistrationCompleted,
  RoomMoved,
  type ExceptionView,
  type RegistrationView,
  type RoomMoveView,
  type StayCard,
  type StayRow,
} from './public/contracts.js';

type Tx = TenantTx<FrontDeskTables>;
type RegistrationRow = Selectable<FrontDeskTables['app.fd_registration']>;
type MoveRow = Selectable<FrontDeskTables['app.fd_room_move']>;
type ExceptionRow = Selectable<FrontDeskTables['app.fd_exception']>;

const MAX_WALK_IN_NIGHTS = 30;
const BALANCE_CHUNK = 8;

const isZero = (amount: string): boolean => /^-?0+(\.0+)?$/.test(amount);

function allowed(permission: string, propertyId: string): boolean {
  try {
    requirePermission(permission, { propertyId });
    return true;
  } catch {
    return false;
  }
}

function reason(value: string | null | undefined, path = 'reason'): string {
  const text = value?.trim() ?? '';
  if (text.length < 3 || text.length > 200)
    throw new ValidationError([{ path, message: 'a reason of 3 to 200 characters is required' }]);
  return text;
}

const registrationView = (r: RegistrationRow): RegistrationView => ({
  id_document_type: r.id_document_type,
  id_verified: r.id_verified,
  completed_at: r.completed_at.toISOString(),
  version: r.version,
});
const moveView = (m: MoveRow): RoomMoveView => ({
  id: m.id,
  from_room_id: m.from_room_id,
  to_room_id: m.to_room_id,
  reason: m.reason,
  moved_at: m.moved_at.toISOString(),
});
const exceptionView = (e: ExceptionRow): ExceptionView => ({
  id: e.id,
  reservation_id: e.reservation_id,
  kind: e.kind,
  room_id: e.room_id,
  amount: e.amount,
  currency: e.currency?.trim() ?? null,
  reason: e.reason,
  created_at: e.created_at.toISOString(),
});

export interface WalkInInput {
  /** An existing profile, or the details of a new one. */
  readonly guest: { readonly guest_id: string } | { readonly new: GuestInput };
  readonly room_type_id: string;
  readonly rate_plan_id: string;
  readonly nights: number;
  readonly adults: number;
  readonly children: number;
  /** A specific room, or null to pick the first free room that housekeeping does not report dirty. */
  readonly room_id: string | null;
  readonly check_in: boolean;
  readonly accept_room_not_ready: boolean;
  readonly reason: string | null;
}

/**
 * O1 Front Desk Operations (module map O1; SPEC_O1). Orchestration and views over B1, B2, B3, F1 and
 * O2: it owns no reservation, room, folio or guest data and adds no permissions, so every action needs
 * the permissions of the module whose data it changes. It owns three small records: the registration
 * the desk verified (Q-09 default: no identity numbers or images), room moves, and recorded overrides.
 *
 * Safe defaults for open policy (documented, not permanent business rules):
 * - Q-09: registration is recorded but never blocks check-in.
 * - Q-10: no shifts or cashiering; every action is attributed to the signed-in user in the audit chain.
 * - Q-32: check-out with a non-zero folio balance is refused unless the caller holds `folio:close` and
 *   gives a reason; nothing is waived, the folio stays open and the override is recorded.
 * - Room readiness: check-in to a room housekeeping reports dirty is refused unless the caller
 *   confirms with a reason; the override is recorded.
 * Not provided because B2 forbids them for a stay in house: extending or shortening a stay and
 * changing room type (an upgrade needs a rate decision B2 has not made).
 */
export class FrontDeskService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly inventory: InventoryService,
    private readonly reservations: ReservationService,
    private readonly guests: GuestService,
    private readonly folios: FolioService,
    private readonly housekeeping: HousekeepingService,
  ) {}

  // ---------------------------------------------------------------- views

  /** Front-desk rows (guest, room, flags, balance) for reservation views the caller already has. */
  rowsFor(
    propertyId: string,
    views: readonly ReservationView[],
    withBalance: boolean,
  ): Promise<StayRow[]> {
    return this.compose(propertyId, views, withBalance);
  }

  async list(
    propertyId: string,
    kind: 'arrivals' | 'departures' | 'in_house',
    date: string | null,
  ): Promise<{ date: string; data: StayRow[] }> {
    const desk = await this.reservations.frontDesk(propertyId, date);
    const rows = await this.compose(propertyId, desk[kind], kind !== 'arrivals');
    return { date: desk.date, data: rows };
  }

  async stay(propertyId: string, reservationId: string): Promise<StayCard> {
    const view = await this.reservations.get(propertyId, reservationId);
    const [row] = await this.compose(propertyId, [view], true);
    if (row === undefined) throw new Error('unreachable');
    return this.tx(async (tx) => {
      const orgId = tx.context.tenant.organizationId;
      const registration = await tx.db
        .selectFrom('app.fd_registration')
        .selectAll()
        .where('organization_id', '=', orgId)
        .where('reservation_id', '=', reservationId)
        .executeTakeFirst();
      const moves = await tx.db
        .selectFrom('app.fd_room_move')
        .selectAll()
        .where('organization_id', '=', orgId)
        .where('reservation_id', '=', reservationId)
        .orderBy('moved_at')
        .limit(200)
        .execute();
      const exceptions = await tx.db
        .selectFrom('app.fd_exception')
        .selectAll()
        .where('organization_id', '=', orgId)
        .where('reservation_id', '=', reservationId)
        .orderBy('created_at')
        .limit(200)
        .execute();
      return {
        stay: row,
        registration: registration === undefined ? null : registrationView(registration),
        room_moves: moves.map(moveView),
        exceptions: exceptions.map(exceptionView),
      };
    });
  }

  /** Recorded overrides in a period (for the manager reviewing them). */
  async exceptions(propertyId: string, from: string, to: string): Promise<ExceptionView[]> {
    requirePermission('reservation:read', { propertyId });
    requirePermission('folio:read', { propertyId });
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.fd_exception')
          .selectAll()
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .where('created_at', '>=', new Date(`${from}T00:00:00Z`))
          .where('created_at', '<', new Date(Date.parse(`${to}T00:00:00Z`) + 86_400_000))
          .orderBy('created_at', 'desc')
          .limit(500)
          .execute()
      ).map(exceptionView),
    );
  }

  // ---------------------------------------------------------------- registration

  async registration(
    propertyId: string,
    reservationId: string,
    input: { id_document_type: IdDocumentType; id_verified: boolean },
  ): Promise<RegistrationView> {
    requirePermission('reservation:stay:manage', { propertyId });
    const reservation = await this.reservations.get(propertyId, reservationId);
    if (reservation.status !== 'confirmed' && reservation.status !== 'in_house')
      throw new StateConflictError(`reservation.${reservation.status}`);
    return this.tx(async (tx) => {
      const actor = tx.context.actor.id;
      const before = await tx.db
        .selectFrom('app.fd_registration')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('reservation_id', '=', reservationId)
        .forUpdate()
        .executeTakeFirst();
      const row =
        before === undefined
          ? await tx.db
              .insertInto('app.fd_registration')
              .values({
                organization_id: tx.context.tenant.organizationId,
                property_id: propertyId,
                reservation_id: reservationId,
                id_document_type: input.id_document_type,
                id_verified: input.id_verified,
                completed_by: actor,
                updated_by: actor,
              })
              .returningAll()
              .executeTakeFirstOrThrow()
          : await tx.db
              .updateTable('app.fd_registration')
              .set({
                id_document_type: input.id_document_type,
                id_verified: input.id_verified,
                version: before.version + 1,
                updated_at: new Date(),
                updated_by: actor,
              })
              .where('organization_id', '=', before.organization_id)
              .where('reservation_id', '=', reservationId)
              .returningAll()
              .executeTakeFirstOrThrow();
      await appendAudit(tx, FRONTDESK_MANIFEST, {
        table: 'app.fd_registration',
        action: 'frontdesk.registration.recorded',
        entityType: 'registration',
        entityId: reservationId,
        entityVersion: row.version,
        propertyId,
        changes: {
          id_document_type: {
            ...(before !== undefined ? { before: before.id_document_type } : {}),
            after: row.id_document_type,
          },
          id_verified: {
            ...(before !== undefined ? { before: before.id_verified } : {}),
            after: row.id_verified,
          },
        },
      });
      if (row.id_verified && before?.id_verified !== true)
        await publishEvent(
          tx,
          RegistrationCompleted,
          {
            reservation_id: reservationId,
            id_document_type: row.id_document_type,
            id_verified: true,
          },
          { propertyId },
        );
      return registrationView(row);
    });
  }

  // ---------------------------------------------------------------- check-in, check-out, room move

  /** Check-in with the room-readiness rule (default: a dirty room is refused unless confirmed with a reason). */
  async checkIn(
    propertyId: string,
    reservationId: string,
    expectedVersion: number,
    options: { accept_room_not_ready: boolean; reason: string | null },
  ): Promise<ReservationView> {
    requirePermission('reservation:stay:manage', { propertyId });
    const view = await this.reservations.get(propertyId, reservationId);
    if (view.version !== expectedVersion) throw new VersionConflictError(view.version);
    let override: { roomId: string; reason: string } | null = null;
    if (view.status === 'confirmed' && view.assigned_room_id !== null) {
      const status = (
        await this.housekeeping.roomStatuses(propertyId, [view.assigned_room_id])
      ).get(view.assigned_room_id);
      if (status === 'dirty') {
        if (!options.accept_room_not_ready)
          throw new StateConflictError('frontdesk.room_not_ready');
        override = { roomId: view.assigned_room_id, reason: reason(options.reason) };
      }
    }
    const checkedIn = await this.reservations.checkIn(propertyId, reservationId, expectedVersion);
    if (override !== null)
      await this.recordException(propertyId, reservationId, 'room_not_ready', {
        roomId: override.roomId,
        amount: null,
        currency: null,
        reason: override.reason,
      });
    return checkedIn;
  }

  /**
   * Check-out. A non-zero folio balance (Q-32 default) refuses the check-out unless the caller holds
   * `folio:close` and gives a reason; nothing is waived and the override is recorded.
   */
  async checkOut(
    propertyId: string,
    reservationId: string,
    expectedVersion: number,
    options: { balance_exception_reason: string | null },
  ): Promise<ReservationView> {
    requirePermission('reservation:stay:manage', { propertyId });
    const view = await this.reservations.get(propertyId, reservationId);
    if (view.version !== expectedVersion) throw new VersionConflictError(view.version);
    let exception: { amount: string; currency: string; reason: string } | null = null;
    if (view.status === 'in_house') {
      const balance = await this.folios.balanceFor(propertyId, reservationId);
      if (balance !== null && !isZero(balance.balance)) {
        if (options.balance_exception_reason === null)
          throw new StateConflictError('frontdesk.balance_due');
        requirePermission('folio:close', { propertyId });
        exception = {
          amount: balance.balance,
          currency: balance.currency,
          reason: reason(options.balance_exception_reason, 'balance_exception_reason'),
        };
      }
    }
    const checkedOut = await this.reservations.checkOut(propertyId, reservationId, expectedVersion);
    if (exception !== null)
      await this.recordException(propertyId, reservationId, 'balance_due', {
        roomId: view.assigned_room_id,
        ...exception,
      });
    return checkedOut;
  }

  /**
   * Moves the guest to another room of the same type (B2 forbids changing type for a stay in house).
   * A room a guest has left is marked dirty for housekeeping when the caller's move was of a stay in
   * house; that step is reported, never silently skipped.
   */
  async moveRoom(
    propertyId: string,
    reservationId: string,
    expectedVersion: number,
    roomId: string,
    moveReason: string,
  ): Promise<{ reservation: ReservationView; old_room_marked_dirty: boolean }> {
    requirePermission('reservation:stay:manage', { propertyId });
    const why = reason(moveReason);
    const before = await this.reservations.get(propertyId, reservationId);
    if (before.assigned_room_id === roomId) throw new StateConflictError('frontdesk.same_room');
    const reservation = await this.reservations.assignRoom(
      propertyId,
      reservationId,
      expectedVersion,
      roomId,
    );
    await this.tx(async (tx) => {
      const row = await tx.db
        .insertInto('app.fd_room_move')
        .values({
          id: uuidv7(),
          organization_id: tx.context.tenant.organizationId,
          property_id: propertyId,
          reservation_id: reservationId,
          from_room_id: before.assigned_room_id,
          to_room_id: roomId,
          reason: why,
          moved_by: tx.context.actor.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await appendAudit(tx, FRONTDESK_MANIFEST, {
        table: 'app.fd_room_move',
        action: 'frontdesk.room.moved',
        entityType: 'room_move',
        entityId: row.id,
        entityVersion: null,
        propertyId,
        changes: {
          reservation_id: { after: reservationId },
          from_room_id: { after: row.from_room_id },
          to_room_id: { after: row.to_room_id },
          reason: { after: row.reason },
        },
      });
      await publishEvent(
        tx,
        RoomMoved,
        {
          reservation_id: reservationId,
          from_room_id: before.assigned_room_id,
          to_room_id: roomId,
        },
        { propertyId },
      );
    });
    let marked = false;
    if (before.status === 'in_house' && before.assigned_room_id !== null) {
      await this.housekeeping.markVacated(propertyId, before.assigned_room_id);
      marked = true;
    }
    return { reservation, old_room_marked_dirty: marked };
  }

  // ---------------------------------------------------------------- walk-in

  /**
   * A guest without a booking: profile (or an existing one), reservation for tonight, room, and
   * optionally check-in, each step through its owning module. The steps are separate commitments, so
   * a failure leaves the earlier ones in place (a confirmed reservation shows in arrivals) and
   * repeating the request with the same Idempotency-Key resumes where it stopped.
   */
  async walkIn(
    propertyId: string,
    input: WalkInInput,
    request: IdempotentRequest,
  ): Promise<{ guest_id: string; reservation: ReservationView; completed: string[] }> {
    requirePermission('reservation:create', { propertyId });
    requirePermission('reservation:stay:manage', { propertyId });
    if (input.nights < 1 || input.nights > MAX_WALK_IN_NIGHTS)
      throw new ValidationError([
        { path: 'nights', message: `between 1 and ${MAX_WALK_IN_NIGHTS}` },
      ]);
    const completed: string[] = [];
    const step = (operation: string, body: unknown): IdempotentRequest => ({
      operation: `frontdesk.walk_in.${operation}`,
      key: request.key,
      fingerprint: requestFingerprint({
        method: 'POST',
        routeTemplate: `frontdesk.walk_in.${operation}`,
        pathParams: { property_id: propertyId },
        query: {},
        body,
        ifMatch: null,
      }),
    });

    let guestId: string;
    if ('guest_id' in input.guest) guestId = input.guest.guest_id;
    else {
      const created = await this.guests.create(input.guest.new, step('guest', input.guest.new));
      guestId = (created.body as { id: string }).id;
      completed.push('guest');
    }

    const today = await this.reservations.propertyToday(propertyId);
    const departure = new Date(Date.parse(`${today}T00:00:00Z`) + input.nights * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const booking = {
      guest_id: guestId,
      room_type_id: input.room_type_id,
      rate_plan_id: input.rate_plan_id,
      arrival: today,
      departure,
      adults: input.adults,
      children: input.children,
      source: 'walk_in' as const,
      notes: null,
    };
    const created = await this.reservations.create(
      propertyId,
      booking,
      step('reservation', booking),
    );
    let reservation = created.body as ReservationView;
    if (reservation.status !== 'confirmed' && reservation.status !== 'in_house')
      throw new StateConflictError(`frontdesk.walk_in_${reservation.status}`);
    completed.push('reservation');

    if (reservation.assigned_room_id === null) {
      const roomId = input.room_id ?? (await this.pickRoom(propertyId, reservation.id));
      if (roomId === null) throw new StateConflictError('frontdesk.no_room_ready');
      reservation = await this.reservations.assignRoom(
        propertyId,
        reservation.id,
        reservation.version,
        roomId,
      );
      completed.push('room');
    }

    if (input.check_in && reservation.status === 'confirmed') {
      reservation = await this.checkIn(propertyId, reservation.id, reservation.version, {
        accept_room_not_ready: input.accept_room_not_ready,
        reason: input.reason,
      });
      completed.push('check_in');
    }
    return { guest_id: guestId, reservation, completed };
  }

  // ---------------------------------------------------------------- internals

  /** The first free room of the reservation's type that housekeeping does not report dirty. */
  private async pickRoom(propertyId: string, reservationId: string): Promise<string | null> {
    const free = await this.reservations.availableRooms(propertyId, reservationId);
    const statuses = await this.housekeeping.roomStatuses(
      propertyId,
      free.map((r) => r.id),
    );
    return free.find((r) => statuses.get(r.id) !== 'dirty')?.id ?? null;
  }

  private async recordException(
    propertyId: string,
    reservationId: string,
    kind: ExceptionKind,
    detail: {
      roomId: string | null;
      amount: string | null;
      currency: string | null;
      reason: string;
    },
  ): Promise<void> {
    await this.tx(async (tx) => {
      const row = await tx.db
        .insertInto('app.fd_exception')
        .values({
          id: uuidv7(),
          organization_id: tx.context.tenant.organizationId,
          property_id: propertyId,
          reservation_id: reservationId,
          kind,
          room_id: detail.roomId,
          amount: detail.amount,
          currency: detail.currency,
          reason: detail.reason,
          created_by: tx.context.actor.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await appendAudit(tx, FRONTDESK_MANIFEST, {
        table: 'app.fd_exception',
        action: `frontdesk.exception.${kind}`,
        entityType: 'front_desk_exception',
        entityId: row.id,
        entityVersion: null,
        propertyId,
        changes: {
          reservation_id: { after: reservationId },
          kind: { after: kind },
          ...(detail.amount !== null ? { amount: { after: detail.amount } } : {}),
          reason: { after: row.reason },
        },
      });
      await publishEvent(
        tx,
        ExceptionRecorded,
        { reservation_id: reservationId, kind },
        { propertyId },
      );
    });
  }

  /** Joins reservations with guest, room, housekeeping, registration and folio facts the caller may read. */
  private async compose(
    propertyId: string,
    views: readonly ReservationView[],
    withBalance: boolean,
  ): Promise<StayRow[]> {
    const canGuests = allowed('crm:guest:read', propertyId);
    const canFolio = allowed('folio:read', propertyId);
    const canHousekeeping = allowed('housekeeping:read', propertyId);

    const guestNames = new Map<string, string>();
    if (canGuests)
      for (const id of new Set(views.map((v) => v.guest_id))) {
        const g = await this.guests.summaryOf(id);
        if (g !== null) guestNames.set(id, g.display_name);
      }
    const typeNames = new Map<string, string>();
    for (const id of new Set(views.map((v) => v.room_type_id))) {
      const t = await this.inventory.roomTypeInfo(propertyId, id);
      if (t !== null) typeNames.set(id, t.name);
    }
    const roomIds = [
      ...new Set(views.flatMap((v) => (v.assigned_room_id === null ? [] : [v.assigned_room_id]))),
    ];
    const roomNumbers = new Map<string, string>();
    for (const id of roomIds) {
      const r = await this.inventory.roomInfo(propertyId, id);
      if (r !== null) roomNumbers.set(id, r.number);
    }
    const statuses = canHousekeeping
      ? await this.housekeeping.roomStatuses(propertyId, roomIds)
      : new Map<string, 'dirty' | 'clean' | 'inspected'>();
    const registered = await this.tx(async (tx) => {
      if (views.length === 0) return new Set<string>();
      const rows = await tx.db
        .selectFrom('app.fd_registration')
        .select('reservation_id')
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('id_verified', '=', true)
        .where(
          'reservation_id',
          'in',
          views.map((v) => v.id),
        )
        .execute();
      return new Set(rows.map((r) => r.reservation_id));
    });

    const balances = new Map<string, { currency: string; amount: string }>();
    if (withBalance && canFolio) {
      const due = views.filter((v) => v.status === 'in_house' || v.status === 'checked_out');
      for (let i = 0; i < due.length; i += BALANCE_CHUNK) {
        await Promise.all(
          due.slice(i, i + BALANCE_CHUNK).map(async (v) => {
            const b = await this.folios.balanceFor(propertyId, v.id);
            if (b !== null) balances.set(v.id, { currency: b.currency, amount: b.balance });
          }),
        );
      }
    }

    return views.map((v) => {
      const roomId = v.assigned_room_id;
      const hk = roomId === null ? null : (statuses.get(roomId) ?? null);
      const balance = balances.get(v.id) ?? null;
      return {
        reservation_id: v.id,
        confirmation_code: v.confirmation_code,
        status: v.status,
        source: v.source,
        arrival: v.arrival,
        departure: v.departure,
        nights: v.nights,
        adults: v.adults,
        children: v.children,
        version: v.version,
        guest: guestNames.has(v.guest_id)
          ? { id: v.guest_id, display_name: guestNames.get(v.guest_id) ?? '' }
          : null,
        room_type: typeNames.has(v.room_type_id)
          ? { id: v.room_type_id, name: typeNames.get(v.room_type_id) ?? '' }
          : null,
        room:
          roomId === null
            ? null
            : { id: roomId, number: roomNumbers.get(roomId) ?? '?', housekeeping_status: hk },
        registration_complete: registered.has(v.id),
        balance,
        flags: {
          needs_room: v.status === 'confirmed' && roomId === null,
          room_not_ready: v.status === 'confirmed' && roomId !== null && hk === 'dirty',
          balance_due: v.status === 'in_house' && balance !== null && !isZero(balance.amount),
          registration_pending: !registered.has(v.id),
        },
      };
    });
  }

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction<FrontDeskTables, T>(FRONTDESK_MANIFEST, work);
  }
}
