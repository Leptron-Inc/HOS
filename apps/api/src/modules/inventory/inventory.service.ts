import {
  appendAudit,
  etag,
  NotFoundError,
  publishEvent,
  StateConflictError,
  uuidv7,
  ValidationError,
  VersionConflictError,
  isUniqueViolation,
  type IdempotencyStore,
  type IdempotentRequest,
  type Selectable,
  type TenantDatabase,
  type TenantTx,
  type WriteResult,
} from '../../kernel/public.js';
import { requirePermission } from '../iam/public/authorizer.js';
import { INVENTORY_MANIFEST, type InventoryTables } from './inventory.manifest.js';
import {
  AvailabilityChanged,
  RateChanged,
  RestrictionChanged,
  RoomCreated,
  RoomUpdated,
  type AvailabilityView,
  type NightAvailability,
  type RatePlanView,
  type RoomTypeView,
  type RoomView,
} from './public/contracts.js';
import { addDays, decimalAdd, nightsBetween, onWeekdays, validateStay } from './stay-dates.js';

type Tx = TenantTx<InventoryTables>;
type Status = 'active' | 'inactive';

const roomTypeView = (r: Selectable<InventoryTables['app.inv_room_type']>): RoomTypeView => ({
  id: r.id,
  code: r.code,
  name: r.name,
  max_occupancy: r.max_occupancy,
  status: r.status,
  version: r.version,
});
const roomView = (r: Selectable<InventoryTables['app.inv_room']>): RoomView => ({
  id: r.id,
  room_type_id: r.room_type_id,
  number: r.number,
  floor: r.floor,
  status: r.status,
  version: r.version,
});
const ratePlanView = (r: Selectable<InventoryTables['app.inv_rate_plan']>): RatePlanView => ({
  id: r.id,
  code: r.code,
  name: r.name,
  currency: r.currency,
  status: r.status,
  version: r.version,
});

/**
 * B1 Inventory & Rate Engine: room types, rooms, nightly sellable inventory, rate plans, rates,
 * restrictions and availability (module map B1; SPEC_B1 draft). Holds are in HoldService.
 */
export class InventoryService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly idempotency: IdempotencyStore,
  ) {}

  // ---------------------------------------------------------------- room types

  listRoomTypes(propertyId: string): Promise<RoomTypeView[]> {
    requirePermission('inventory:room:read', { propertyId });
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.inv_room_type')
          .selectAll()
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .orderBy('code')
          .limit(500)
          .execute()
      ).map(roomTypeView),
    );
  }

  createRoomType(
    propertyId: string,
    input: { code: string; name: string; max_occupancy: number },
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('inventory:room:write', { propertyId });
    return this.tx((tx) =>
      this.idempotency.run(tx, INVENTORY_MANIFEST, request, async () => {
        const id = uuidv7();
        const row = await unique('inventory.room_type_code_taken', () =>
          tx.db
            .insertInto('app.inv_room_type')
            .values({
              id,
              organization_id: tx.context.tenant.organizationId,
              property_id: propertyId,
              code: input.code,
              name: input.name,
              max_occupancy: input.max_occupancy,
              status: 'active',
              created_by: tx.context.actor.id,
              updated_by: tx.context.actor.id,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        );
        await this.audit(
          tx,
          'app.inv_room_type',
          'inventory.room_type.created',
          'room_type',
          id,
          1,
          propertyId,
          {
            code: { after: input.code },
            name: { after: input.name },
            max_occupancy: { after: input.max_occupancy },
            status: { after: 'active' },
          },
        );
        return { status: 201, headers: { etag: etag(1) }, body: roomTypeView(row) };
      }),
    );
  }

  updateRoomType(
    propertyId: string,
    id: string,
    expectedVersion: number,
    changes: {
      name?: string | undefined;
      max_occupancy?: number | undefined;
      status?: Status | undefined;
    },
  ): Promise<RoomTypeView> {
    requirePermission('inventory:room:write', { propertyId });
    return this.tx(async (tx) => {
      const current = await tx.db
        .selectFrom('app.inv_room_type')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('id', '=', id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (current === undefined) throw new NotFoundError();
      if (current.version !== expectedVersion) throw new VersionConflictError(current.version);
      const next = {
        name: changes.name ?? current.name,
        max_occupancy: changes.max_occupancy ?? current.max_occupancy,
        status: changes.status ?? current.status,
      };
      const updated = await tx.db
        .updateTable('app.inv_room_type')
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
      await this.audit(
        tx,
        'app.inv_room_type',
        'inventory.room_type.updated',
        'room_type',
        id,
        updated.version,
        propertyId,
        diff(current, next),
      );
      return roomTypeView(updated);
    });
  }

  // ---------------------------------------------------------------- rooms

  listRooms(propertyId: string, roomTypeId: string | null): Promise<RoomView[]> {
    requirePermission('inventory:room:read', { propertyId });
    return this.tx(async (tx) => {
      let query = tx.db
        .selectFrom('app.inv_room')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId);
      if (roomTypeId !== null) query = query.where('room_type_id', '=', roomTypeId);
      return (await query.orderBy('number').limit(2000).execute()).map(roomView);
    });
  }

  createRoom(
    propertyId: string,
    input: { room_type_id: string; number: string; floor: string | null },
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('inventory:room:write', { propertyId });
    return this.tx((tx) =>
      this.idempotency.run(tx, INVENTORY_MANIFEST, request, async () => {
        await this.requireRoomType(tx, propertyId, input.room_type_id);
        const id = uuidv7();
        const row = await unique('inventory.room_number_taken', () =>
          tx.db
            .insertInto('app.inv_room')
            .values({
              id,
              organization_id: tx.context.tenant.organizationId,
              property_id: propertyId,
              room_type_id: input.room_type_id,
              number: input.number,
              floor: input.floor,
              status: 'active',
              created_by: tx.context.actor.id,
              updated_by: tx.context.actor.id,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        );
        await this.audit(tx, 'app.inv_room', 'inventory.room.created', 'room', id, 1, propertyId, {
          room_type_id: { after: input.room_type_id },
          number: { after: input.number },
          floor: { after: input.floor },
          status: { after: 'active' },
        });
        await publishEvent(
          tx,
          RoomCreated,
          { room_id: id, room_type_id: input.room_type_id },
          { propertyId },
        );
        return { status: 201, headers: { etag: etag(1) }, body: roomView(row) };
      }),
    );
  }

  updateRoom(
    propertyId: string,
    id: string,
    expectedVersion: number,
    changes: {
      floor?: string | null | undefined;
      status?: Status | undefined;
      room_type_id?: string | undefined;
    },
  ): Promise<RoomView> {
    requirePermission('inventory:room:write', { propertyId });
    return this.tx(async (tx) => {
      const current = await tx.db
        .selectFrom('app.inv_room')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('id', '=', id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (current === undefined) throw new NotFoundError();
      if (current.version !== expectedVersion) throw new VersionConflictError(current.version);
      if (changes.room_type_id !== undefined)
        await this.requireRoomType(tx, propertyId, changes.room_type_id);
      const next = {
        floor: changes.floor === undefined ? current.floor : changes.floor,
        status: changes.status ?? current.status,
        room_type_id: changes.room_type_id ?? current.room_type_id,
      };
      const updated = await tx.db
        .updateTable('app.inv_room')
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
      await this.audit(
        tx,
        'app.inv_room',
        'inventory.room.updated',
        'room',
        id,
        updated.version,
        propertyId,
        diff(current, next),
      );
      await publishEvent(
        tx,
        RoomUpdated,
        {
          room_id: id,
          room_type_id: updated.room_type_id,
          status: updated.status,
          version: updated.version,
        },
        { propertyId },
      );
      return roomView(updated);
    });
  }

  // ---------------------------------------------------------------- sellable inventory

  /**
   * Sets (or clears, with null) the sellable total for each night in [from, to). A total below the
   * rooms already held for a night is refused: B1 never oversells (module map B1).
   */
  setInventoryTotal(
    propertyId: string,
    roomTypeId: string,
    from: string,
    to: string,
    total: number | null,
  ): Promise<{ nights: number }> {
    requirePermission('inventory:room:write', { propertyId });
    const nights = nightsBetween(from, to, 366);
    return this.tx(async (tx) => {
      await this.requireRoomType(tx, propertyId, roomTypeId);
      const activeRooms = await countActiveRooms(tx, propertyId, roomTypeId);
      await ensureAllocations(tx, propertyId, roomTypeId, nights);
      const rows = await lockAllocations(tx, propertyId, roomTypeId, nights);
      const below = rows.find((r) => r.held > (total ?? activeRooms));
      if (below !== undefined) throw new StateConflictError('inventory.total_below_held');
      for (const row of rows) {
        await tx.db
          .updateTable('app.inv_allocation')
          .set({
            total_override: total,
            version: row.version + 1,
            updated_at: new Date(),
            updated_by: tx.context.actor.id,
          })
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .where('room_type_id', '=', roomTypeId)
          .where('stay_date', '=', row.stay_date)
          .execute();
      }
      await this.audit(
        tx,
        'app.inv_allocation',
        'inventory.total.changed',
        'room_type',
        roomTypeId,
        null,
        propertyId,
        {
          total_override: { after: total },
          stay_date: { after: `${from}..${to}` },
        },
      );
      await publishEvent(
        tx,
        AvailabilityChanged,
        { room_type_id: roomTypeId, from, to },
        { propertyId },
      );
      return { nights: nights.length };
    });
  }

  // ---------------------------------------------------------------- rate plans, rates, restrictions

  listRatePlans(propertyId: string): Promise<RatePlanView[]> {
    requirePermission('inventory:availability:read', { propertyId });
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.inv_rate_plan')
          .selectAll()
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .orderBy('code')
          .limit(500)
          .execute()
      ).map(ratePlanView),
    );
  }

  createRatePlan(
    propertyId: string,
    input: { code: string; name: string; currency: string },
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('inventory:rate:write', { propertyId });
    return this.tx((tx) =>
      this.idempotency.run(tx, INVENTORY_MANIFEST, request, async () => {
        const id = uuidv7();
        const row = await unique('inventory.rate_plan_code_taken', () =>
          tx.db
            .insertInto('app.inv_rate_plan')
            .values({
              id,
              organization_id: tx.context.tenant.organizationId,
              property_id: propertyId,
              code: input.code,
              name: input.name,
              currency: input.currency,
              status: 'active',
              created_by: tx.context.actor.id,
              updated_by: tx.context.actor.id,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        );
        await this.audit(
          tx,
          'app.inv_rate_plan',
          'inventory.rate_plan.created',
          'rate_plan',
          id,
          1,
          propertyId,
          {
            code: { after: input.code },
            name: { after: input.name },
            currency: { after: input.currency },
            status: { after: 'active' },
          },
        );
        return { status: 201, headers: { etag: etag(1) }, body: ratePlanView(row) };
      }),
    );
  }

  updateRatePlan(
    propertyId: string,
    id: string,
    expectedVersion: number,
    changes: { name?: string | undefined; status?: Status | undefined },
  ): Promise<RatePlanView> {
    requirePermission('inventory:rate:write', { propertyId });
    return this.tx(async (tx) => {
      const current = await tx.db
        .selectFrom('app.inv_rate_plan')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('id', '=', id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (current === undefined) throw new NotFoundError();
      if (current.version !== expectedVersion) throw new VersionConflictError(current.version);
      const next = { name: changes.name ?? current.name, status: changes.status ?? current.status };
      const updated = await tx.db
        .updateTable('app.inv_rate_plan')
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
      await this.audit(
        tx,
        'app.inv_rate_plan',
        'inventory.rate_plan.updated',
        'rate_plan',
        id,
        updated.version,
        propertyId,
        diff(current, next),
      );
      return ratePlanView(updated);
    });
  }

  /** Sets one nightly amount for every night in [from, to). Source of the change is the user (module map B1). */
  setRates(
    propertyId: string,
    input: {
      rate_plan_id: string;
      room_type_id: string;
      from: string;
      to: string;
      amount: string;
      /** Only these weekdays (0 = Sunday to 6 = Saturday); every night of the period when absent. */
      weekdays?: readonly number[] | undefined;
    },
  ): Promise<{ nights: number }> {
    requirePermission('inventory:rate:write', { propertyId });
    const nights = onWeekdays(nightsBetween(input.from, input.to, 731), input.weekdays);
    return this.tx(async (tx) => {
      await this.requireRoomType(tx, propertyId, input.room_type_id);
      await this.requireRatePlan(tx, propertyId, input.rate_plan_id);
      const organizationId = tx.context.tenant.organizationId;
      await tx.db
        .insertInto('app.inv_rate')
        .values(
          nights.map((stay_date) => ({
            organization_id: organizationId,
            property_id: propertyId,
            rate_plan_id: input.rate_plan_id,
            room_type_id: input.room_type_id,
            stay_date,
            amount: input.amount,
            updated_by: tx.context.actor.id,
          })),
        )
        .onConflict((oc) =>
          oc
            .columns([
              'organization_id',
              'property_id',
              'rate_plan_id',
              'room_type_id',
              'stay_date',
            ])
            .doUpdateSet((eb) => ({
              amount: eb.ref('excluded.amount'),
              version: eb('app.inv_rate.version', '+', 1),
              updated_at: new Date(),
              updated_by: eb.ref('excluded.updated_by'),
            })),
        )
        .execute();
      await this.audit(
        tx,
        'app.inv_rate',
        'rate.rate.changed',
        'rate_plan',
        input.rate_plan_id,
        null,
        propertyId,
        {
          room_type_id: { after: input.room_type_id },
          stay_date: { after: `${input.from}..${input.to}` },
          amount: { after: input.amount },
        },
      );
      await publishEvent(
        tx,
        RateChanged,
        {
          rate_plan_id: input.rate_plan_id,
          room_type_id: input.room_type_id,
          from: input.from,
          to: input.to,
        },
        { propertyId },
      );
      return { nights: nights.length };
    });
  }

  setRestrictions(
    propertyId: string,
    input: {
      rate_plan_id: string;
      room_type_id: string;
      from: string;
      to: string;
      min_stay: number | null;
      max_stay: number | null;
      closed_to_arrival: boolean;
      stop_sell: boolean;
      weekdays?: readonly number[] | undefined;
    },
  ): Promise<{ nights: number }> {
    requirePermission('inventory:restriction:write', { propertyId });
    if (input.min_stay !== null && input.max_stay !== null && input.min_stay > input.max_stay)
      throw new ValidationError([{ path: 'min_stay', message: 'must not exceed max_stay' }]);
    const nights = onWeekdays(nightsBetween(input.from, input.to, 731), input.weekdays);
    return this.tx(async (tx) => {
      await this.requireRoomType(tx, propertyId, input.room_type_id);
      await this.requireRatePlan(tx, propertyId, input.rate_plan_id);
      const organizationId = tx.context.tenant.organizationId;
      await tx.db
        .insertInto('app.inv_restriction')
        .values(
          nights.map((stay_date) => ({
            organization_id: organizationId,
            property_id: propertyId,
            rate_plan_id: input.rate_plan_id,
            room_type_id: input.room_type_id,
            stay_date,
            min_stay: input.min_stay,
            max_stay: input.max_stay,
            closed_to_arrival: input.closed_to_arrival,
            stop_sell: input.stop_sell,
            updated_by: tx.context.actor.id,
          })),
        )
        .onConflict((oc) =>
          oc
            .columns([
              'organization_id',
              'property_id',
              'rate_plan_id',
              'room_type_id',
              'stay_date',
            ])
            .doUpdateSet((eb) => ({
              min_stay: eb.ref('excluded.min_stay'),
              max_stay: eb.ref('excluded.max_stay'),
              closed_to_arrival: eb.ref('excluded.closed_to_arrival'),
              stop_sell: eb.ref('excluded.stop_sell'),
              version: eb('app.inv_restriction.version', '+', 1),
              updated_at: new Date(),
              updated_by: eb.ref('excluded.updated_by'),
            })),
        )
        .execute();
      await this.audit(
        tx,
        'app.inv_restriction',
        'rate.restriction.changed',
        'rate_plan',
        input.rate_plan_id,
        null,
        propertyId,
        {
          room_type_id: { after: input.room_type_id },
          stay_date: { after: `${input.from}..${input.to}` },
          min_stay: { after: input.min_stay },
          max_stay: { after: input.max_stay },
          closed_to_arrival: { after: input.closed_to_arrival },
          stop_sell: { after: input.stop_sell },
        },
      );
      await publishEvent(
        tx,
        RestrictionChanged,
        {
          rate_plan_id: input.rate_plan_id,
          room_type_id: input.room_type_id,
          from: input.from,
          to: input.to,
        },
        { propertyId },
      );
      return { nights: nights.length };
    });
  }

  // ---------------------------------------------------------------- availability

  /** Availability for a stay [arrival, departure), per active room type, with rates when a plan is given. */
  availability(
    propertyId: string,
    query: {
      arrival: string;
      departure: string;
      roomTypeId: string | null;
      ratePlanId: string | null;
    },
  ): Promise<AvailabilityView[]> {
    requirePermission('inventory:availability:read', { propertyId });
    return this.availabilityOf(propertyId, query);
  }

  /**
   * Internal interface for B2 (no staff permission: the caller authorizes the booking): prices a
   * stay for one room type and rate plan, with the same bookability rules as the availability API.
   */
  async quote(
    propertyId: string,
    query: { arrival: string; departure: string; roomTypeId: string; ratePlanId: string },
  ): Promise<AvailabilityView | null> {
    const [result] = await this.availabilityOf(propertyId, query);
    return result ?? null;
  }

  /** Internal interface for B2: a room's type and status, for room assignment. */
  roomInfo(propertyId: string, roomId: string): Promise<RoomView | null> {
    return this.tx(async (tx) => {
      const row = await tx.db
        .selectFrom('app.inv_room')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('id', '=', roomId)
        .executeTakeFirst();
      return row === undefined ? null : roomView(row);
    });
  }

  /** Internal interface for B2: the active rooms of a room type (room assignment). */
  activeRoomsOfType(propertyId: string, roomTypeId: string): Promise<RoomView[]> {
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.inv_room')
          .selectAll()
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .where('room_type_id', '=', roomTypeId)
          .where('status', '=', 'active')
          .orderBy('number')
          .limit(2000)
          .execute()
      ).map(roomView),
    );
  }

  /** Internal interface for B2: a room type's name and occupancy, for reservation views. */
  roomTypeInfo(propertyId: string, roomTypeId: string): Promise<RoomTypeView | null> {
    return this.tx(async (tx) => {
      const row = await tx.db
        .selectFrom('app.inv_room_type')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('id', '=', roomTypeId)
        .executeTakeFirst();
      return row === undefined ? null : roomTypeView(row);
    });
  }

  private availabilityOf(
    propertyId: string,
    query: {
      arrival: string;
      departure: string;
      roomTypeId: string | null;
      ratePlanId: string | null;
    },
  ): Promise<AvailabilityView[]> {
    const nights = validateStay(query.arrival, query.departure);
    return this.tx(async (tx) => {
      const organizationId = tx.context.tenant.organizationId;
      let types = tx.db
        .selectFrom('app.inv_room_type')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('property_id', '=', propertyId)
        .where('status', '=', 'active');
      if (query.roomTypeId !== null) types = types.where('id', '=', query.roomTypeId);
      const roomTypes = await types.orderBy('code').execute();
      const plan =
        query.ratePlanId === null
          ? null
          : await this.requireRatePlan(tx, propertyId, query.ratePlanId);
      const results: AvailabilityView[] = [];
      for (const type of roomTypes) {
        const activeRooms = await countActiveRooms(tx, propertyId, type.id);
        const allocations = await tx.db
          .selectFrom('app.inv_allocation')
          .select(['stay_date', 'total_override', 'held'])
          .where('organization_id', '=', organizationId)
          .where('property_id', '=', propertyId)
          .where('room_type_id', '=', type.id)
          .where('stay_date', 'in', nights)
          .execute();
        const rates =
          plan === null
            ? []
            : await tx.db
                .selectFrom('app.inv_rate')
                .select(['stay_date', 'amount'])
                .where('organization_id', '=', organizationId)
                .where('property_id', '=', propertyId)
                .where('rate_plan_id', '=', plan.id)
                .where('room_type_id', '=', type.id)
                .where('stay_date', 'in', nights)
                .execute();
        const restrictions =
          plan === null
            ? []
            : await tx.db
                .selectFrom('app.inv_restriction')
                .selectAll()
                .where('organization_id', '=', organizationId)
                .where('property_id', '=', propertyId)
                .where('rate_plan_id', '=', plan.id)
                .where('room_type_id', '=', type.id)
                .where('stay_date', 'in', nights)
                .execute();
        const night: NightAvailability[] = nights.map((date) => {
          const allocation = allocations.find((a) => a.stay_date === date);
          const restriction = restrictions.find((r) => r.stay_date === date);
          const total = allocation?.total_override ?? activeRooms;
          const held = allocation?.held ?? 0;
          return {
            date,
            total,
            held,
            available: Math.max(0, total - held),
            rate: rates.find((r) => r.stay_date === date)?.amount ?? null,
            closed_to_arrival: restriction?.closed_to_arrival ?? false,
            stop_sell: restriction?.stop_sell ?? false,
            min_stay: restriction?.min_stay ?? null,
            max_stay: restriction?.max_stay ?? null,
          };
        });
        const reasons: string[] = [];
        if (night.some((n) => n.available < 1)) reasons.push('no_availability');
        if (night.some((n) => n.stop_sell)) reasons.push('stop_sell');
        if (night[0]?.closed_to_arrival === true) reasons.push('closed_to_arrival');
        const length = nights.length;
        const minStay = night[0]?.min_stay ?? null;
        const maxStay = night[0]?.max_stay ?? null;
        if (minStay !== null && length < minStay) reasons.push('min_stay');
        if (maxStay !== null && length > maxStay) reasons.push('max_stay');
        if (plan !== null && night.some((n) => n.rate === null)) reasons.push('rate_missing');
        results.push({
          room_type_id: type.id,
          room_type_code: type.code,
          rate_plan_id: plan?.id ?? null,
          currency: plan?.currency ?? null,
          nights: night,
          bookable: reasons.length === 0,
          total_amount:
            plan === null || night.some((n) => n.rate === null)
              ? null
              : night.reduce((sum, n) => decimalAdd(sum, n.rate ?? '0'), '0'),
          reasons,
        });
      }
      return results;
    });
  }

  // ---------------------------------------------------------------- helpers

  private async requireRoomType(tx: Tx, propertyId: string, id: string) {
    const row = await tx.db
      .selectFrom('app.inv_room_type')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (row === undefined)
      throw new ValidationError([{ path: 'room_type_id', message: 'unknown room type' }]);
    return row;
  }

  private async requireRatePlan(tx: Tx, propertyId: string, id: string) {
    const row = await tx.db
      .selectFrom('app.inv_rate_plan')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (row === undefined)
      throw new ValidationError([{ path: 'rate_plan_id', message: 'unknown rate plan' }]);
    return row;
  }

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction<InventoryTables, T>(INVENTORY_MANIFEST, work);
  }

  private audit(
    tx: Tx,
    table: string,
    action: string,
    entityType: string,
    entityId: string,
    version: number | null,
    propertyId: string,
    changes: Record<string, { before?: unknown; after?: unknown }>,
  ): Promise<string> {
    return appendAudit(tx, INVENTORY_MANIFEST, {
      table,
      action,
      entityType,
      entityId,
      entityVersion: version,
      propertyId,
      changes,
    });
  }
}

// ---------------------------------------------------------------- shared with HoldService

export async function countActiveRooms(
  tx: Tx,
  propertyId: string,
  roomTypeId: string,
): Promise<number> {
  const row = await tx.db
    .selectFrom('app.inv_room')
    .select((eb) => eb.fn.countAll<number>().as('n'))
    .where('organization_id', '=', tx.context.tenant.organizationId)
    .where('property_id', '=', propertyId)
    .where('room_type_id', '=', roomTypeId)
    .where('status', '=', 'active')
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

/** Creates missing nightly rows (held 0, no override); existing rows are untouched. */
export async function ensureAllocations(
  tx: Tx,
  propertyId: string,
  roomTypeId: string,
  nights: readonly string[],
): Promise<void> {
  await tx.db
    .insertInto('app.inv_allocation')
    .values(
      nights.map((stay_date) => ({
        organization_id: tx.context.tenant.organizationId,
        property_id: propertyId,
        room_type_id: roomTypeId,
        stay_date,
        updated_by: tx.context.actor.id,
      })),
    )
    .onConflict((oc) =>
      oc.columns(['organization_id', 'property_id', 'room_type_id', 'stay_date']).doNothing(),
    )
    .execute();
}

/** Locks the nightly rows in date order (a fixed order prevents deadlocks between holds). */
export function lockAllocations(
  tx: Tx,
  propertyId: string,
  roomTypeId: string,
  nights: readonly string[],
) {
  return tx.db
    .selectFrom('app.inv_allocation')
    .select(['stay_date', 'total_override', 'held', 'version'])
    .where('organization_id', '=', tx.context.tenant.organizationId)
    .where('property_id', '=', propertyId)
    .where('room_type_id', '=', roomTypeId)
    .where('stay_date', 'in', [...nights])
    .orderBy('stay_date')
    .forUpdate()
    .execute();
}

async function unique<T>(code: string, insert: () => Promise<T>): Promise<T> {
  try {
    return await insert();
  } catch (error) {
    if (isUniqueViolation(error)) throw new StateConflictError(code);
    throw error;
  }
}

function diff<T extends Record<string, unknown>>(
  current: Record<string, unknown>,
  next: T,
): Record<string, { before: unknown; after: unknown }> {
  const out: Record<string, { before: unknown; after: unknown }> = {};
  for (const [key, value] of Object.entries(next)) {
    if (current[key] !== value) out[key] = { before: current[key], after: value };
  }
  return out;
}

export { addDays };
