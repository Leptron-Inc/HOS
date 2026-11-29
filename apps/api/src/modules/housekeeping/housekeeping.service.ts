import {
  appendAudit,
  isUniqueViolation,
  NotFoundError,
  publishEvent,
  StateConflictError,
  uuidv5,
  uuidv7,
  ValidationError,
  VersionConflictError,
  type Selectable,
  type TenantDatabase,
  type TenantTx,
} from '../../kernel/public.js';
import { requirePermission } from '../iam/public/authorizer.js';
import type { InventoryService } from '../inventory/public/index.js';
import type { ReservationService } from '../reservation/public/index.js';
import {
  HOUSEKEEPING_MANIFEST,
  type HousekeepingTables,
  type RoomStatus,
  type TaskKind,
  type TaskStatus,
} from './housekeeping.manifest.js';
import {
  InspectionCompleted,
  RoomStatusChanged,
  TaskCompleted,
  type LostItemView,
  type RoomStatusView,
  type TaskView,
} from './public/contracts.js';

type Tx = TenantTx<HousekeepingTables>;
type TaskRow = Selectable<HousekeepingTables['app.hk_task']>;
type ItemRow = Selectable<HousekeepingTables['app.hk_lost_item']>;

const NAMESPACE = '4a5d3c2e-9b1f-5a7e-8c6d-2e1f0a9b8c7d';

const taskView = (t: TaskRow): TaskView => ({
  id: t.id,
  room_id: t.room_id,
  kind: t.kind,
  business_date: t.business_date,
  reservation_id: t.reservation_id,
  status: t.status,
  assigned_to: t.assigned_to,
  notes: t.notes,
  completed_at: t.completed_at?.toISOString() ?? null,
  version: t.version,
});
const itemView = (i: ItemRow): LostItemView => ({
  id: i.id,
  room_id: i.room_id,
  location: i.location,
  description: i.description,
  status: i.status,
  outcome_note: i.outcome_note,
  found_at: i.found_at.toISOString(),
  version: i.version,
});

function allowed(permission: string, propertyId: string): boolean {
  try {
    requirePermission(permission, { propertyId });
    return true;
  } catch {
    return false;
  }
}

/**
 * O2 Housekeeping Management (module map O2; MM-05). Room housekeeping status, tasks (checkout tasks
 * generated from B2 check-out events, stayover tasks generated for in-house rooms, deep-clean tasks
 * created by supervisors), progress, inspection and lost and found. Every change is version-checked
 * and audited. Whether check-in requires an inspected room is a B2 rule not yet decided (SPEC_B2 §9):
 * O2 publishes the status; nothing blocks check-in.
 */
export class HousekeepingService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly inventory: InventoryService,
    private readonly reservations: ReservationService,
  ) {}

  // ---------------------------------------------------------------- reads

  /** The property's rooms' statuses (rooms never touched read as clean) and the day's tasks. */
  async board(
    propertyId: string,
    date: string,
  ): Promise<{ statuses: RoomStatusView[]; tasks: TaskView[] }> {
    requirePermission('housekeeping:read', { propertyId });
    return this.tx(async (tx) => {
      const orgId = tx.context.tenant.organizationId;
      const statuses = await tx.db
        .selectFrom('app.hk_room_status')
        .selectAll()
        .where('organization_id', '=', orgId)
        .where('property_id', '=', propertyId)
        .limit(5000)
        .execute();
      const tasks = await tx.db
        .selectFrom('app.hk_task')
        .selectAll()
        .where('organization_id', '=', orgId)
        .where('property_id', '=', propertyId)
        .where((eb) =>
          eb.or([
            eb('business_date', '=', date),
            eb('status', 'in', ['open', 'in_progress', 'completed']),
          ]),
        )
        .where('status', '<>', 'cancelled')
        .orderBy('business_date')
        .orderBy('created_at')
        .limit(2000)
        .execute();
      return {
        statuses: statuses.map((s) => ({
          room_id: s.room_id,
          status: s.status,
          version: s.version,
          updated_at: s.updated_at.toISOString(),
        })),
        tasks: tasks.map(taskView),
      };
    });
  }

  /** Open and in-progress tasks assigned to the signed-in housekeeper. */
  async myTasks(propertyId: string): Promise<TaskView[]> {
    requirePermission('housekeeping:task:work', { propertyId });
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.hk_task')
          .selectAll()
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .where('assigned_to', '=', tx.context.actor.id)
          .where('status', 'in', ['open', 'in_progress'])
          .orderBy('business_date')
          .limit(500)
          .execute()
      ).map(taskView),
    );
  }

  // ---------------------------------------------------------------- internal interface for O1

  /** Housekeeping status of rooms (a room never touched reads as clean). No staff permission: O1 authorizes. */
  roomStatuses(propertyId: string, roomIds: readonly string[]): Promise<Map<string, RoomStatus>> {
    return this.tx(async (tx) => {
      const out = new Map<string, RoomStatus>(roomIds.map((id) => [id, 'clean']));
      if (roomIds.length === 0) return out;
      const rows = await tx.db
        .selectFrom('app.hk_room_status')
        .select(['room_id', 'status'])
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('room_id', 'in', roomIds)
        .execute();
      for (const row of rows) out.set(row.room_id, row.status);
      return out;
    });
  }

  /** A guest moved out of this room: it is dirty. No staff permission: O1 authorizes the move. */
  async markVacated(propertyId: string, roomId: string): Promise<void> {
    await this.tx(async (tx) => {
      await this.setStatusIn(tx, propertyId, roomId, 'dirty');
    });
  }

  // ---------------------------------------------------------------- room status

  async setRoomStatus(
    propertyId: string,
    roomId: string,
    status: RoomStatus,
  ): Promise<RoomStatusView> {
    requirePermission('housekeeping:room_status:set', { propertyId });
    await this.requireRoom(propertyId, roomId);
    return this.tx((tx) => this.setStatusIn(tx, propertyId, roomId, status));
  }

  // ---------------------------------------------------------------- tasks

  async createTask(
    propertyId: string,
    input: {
      room_id: string;
      kind: TaskKind;
      business_date: string;
      notes: string | null;
      assigned_to: string | null;
    },
  ): Promise<TaskView> {
    requirePermission('housekeeping:task:assign', { propertyId });
    await this.requireRoom(propertyId, input.room_id);
    return this.tx(async (tx) => {
      try {
        return taskView(
          await this.insertTask(tx, propertyId, { id: uuidv7(), ...input, reservation_id: null }),
        );
      } catch (error) {
        if (isUniqueViolation(error)) throw new StateConflictError('housekeeping.task_exists');
        throw error;
      }
    });
  }

  /** Stayover tasks for every in-house room on a date (idempotent: existing tasks are kept). */
  async generateStayovers(propertyId: string, date: string): Promise<{ created: number }> {
    requirePermission('housekeeping:task:assign', { propertyId });
    const rooms = await this.reservations.inHouseRooms(propertyId);
    return this.tx(async (tx) => {
      let created = 0;
      for (const r of rooms) {
        const inserted = await tx.db
          .insertInto('app.hk_task')
          .values(
            this.taskValues(tx, propertyId, {
              id: uuidv5(NAMESPACE, `stayover|${r.reservation_id}|${date}`),
              room_id: r.room_id,
              kind: 'stayover',
              business_date: date,
              reservation_id: r.reservation_id,
              notes: null,
              assigned_to: null,
            }),
          )
          .onConflict((oc) => oc.doNothing())
          .returningAll()
          .executeTakeFirst();
        if (inserted !== undefined) {
          created += 1;
          await this.auditTask(tx, inserted, 'housekeeping.task.created', {
            kind: { after: 'stayover' },
            status: { after: 'open' },
          });
        }
      }
      return { created };
    });
  }

  async assign(
    propertyId: string,
    taskId: string,
    expectedVersion: number,
    assignee: string | null,
  ): Promise<TaskView> {
    requirePermission('housekeeping:task:assign', { propertyId });
    return this.change(
      propertyId,
      taskId,
      expectedVersion,
      ['open', 'in_progress'],
      { assigned_to: assignee },
      'housekeeping.task.assigned',
    );
  }

  async start(propertyId: string, taskId: string, expectedVersion: number): Promise<TaskView> {
    requirePermission('housekeeping:task:work', { propertyId });
    return this.tx(async (tx) => {
      const t = await this.lockTask(tx, propertyId, taskId, expectedVersion);
      this.requireWorker(propertyId, t, tx.context.actor.id);
      if (t.status !== 'open') throw new StateConflictError(`housekeeping.task_${t.status}`);
      return taskView(
        await this.update(
          tx,
          t,
          {
            status: 'in_progress',
            started_at: new Date(),
            assigned_to: t.assigned_to ?? tx.context.actor.id,
          },
          'housekeeping.task.started',
        ),
      );
    });
  }

  /** Completion makes the room clean; it then waits for inspection. */
  async complete(
    propertyId: string,
    taskId: string,
    expectedVersion: number,
    notes: string | null,
  ): Promise<TaskView> {
    requirePermission('housekeeping:task:work', { propertyId });
    return this.tx(async (tx) => {
      const t = await this.lockTask(tx, propertyId, taskId, expectedVersion);
      this.requireWorker(propertyId, t, tx.context.actor.id);
      if (t.status !== 'in_progress' && t.status !== 'open')
        throw new StateConflictError(`housekeeping.task_${t.status}`);
      const done = await this.update(
        tx,
        t,
        {
          status: 'completed',
          completed_at: new Date(),
          started_at: t.started_at ?? new Date(),
          notes: notes ?? t.notes,
          assigned_to: t.assigned_to ?? tx.context.actor.id,
        },
        'housekeeping.task.completed',
      );
      await publishEvent(
        tx,
        TaskCompleted,
        { task_id: done.id, room_id: done.room_id, kind: done.kind },
        { propertyId },
      );
      await this.setStatusIn(tx, propertyId, done.room_id, 'clean');
      return taskView(done);
    });
  }

  /** Inspection: approval makes the room inspected; rejection reopens the task and the room is dirty. */
  async inspect(
    propertyId: string,
    taskId: string,
    expectedVersion: number,
    result: 'approved' | 'rejected',
    notes: string | null,
  ): Promise<TaskView> {
    requirePermission('housekeeping:inspection:approve', { propertyId });
    return this.tx(async (tx) => {
      const t = await this.lockTask(tx, propertyId, taskId, expectedVersion);
      if (t.status !== 'completed') throw new StateConflictError(`housekeeping.task_${t.status}`);
      const next =
        result === 'approved'
          ? await this.update(
              tx,
              t,
              { status: 'inspected', inspected_at: new Date(), inspected_by: tx.context.actor.id },
              'housekeeping.task.inspected',
            )
          : await this.update(
              tx,
              t,
              { status: 'open', completed_at: null, started_at: null, notes: notes ?? t.notes },
              'housekeeping.task.inspection_rejected',
            );
      await publishEvent(
        tx,
        InspectionCompleted,
        { task_id: t.id, room_id: t.room_id, result },
        { propertyId },
      );
      await this.setStatusIn(
        tx,
        propertyId,
        t.room_id,
        result === 'approved' ? 'inspected' : 'dirty',
      );
      return taskView(next);
    });
  }

  async cancel(propertyId: string, taskId: string, expectedVersion: number): Promise<TaskView> {
    requirePermission('housekeeping:task:assign', { propertyId });
    return this.change(
      propertyId,
      taskId,
      expectedVersion,
      ['open', 'in_progress'],
      { status: 'cancelled' },
      'housekeeping.task.cancelled',
    );
  }

  /**
   * Consumer step for reservation.checked_out (module map O2 "Consumes"): the room becomes dirty and
   * a checkout task is created, once per reservation (duplicate deliveries change nothing).
   */
  async onCheckedOut(
    tx: Tx,
    stay: { reservation_id: string; property_id: string; assigned_room_id: string | null },
    businessDate: string,
  ): Promise<void> {
    if (stay.assigned_room_id === null) return;
    const inserted = await tx.db
      .insertInto('app.hk_task')
      .values(
        this.taskValues(tx, stay.property_id, {
          id: uuidv5(NAMESPACE, `checkout|${stay.reservation_id}`),
          room_id: stay.assigned_room_id,
          kind: 'checkout',
          business_date: businessDate,
          reservation_id: stay.reservation_id,
          notes: null,
          assigned_to: null,
        }),
      )
      .onConflict((oc) => oc.doNothing())
      .returningAll()
      .executeTakeFirst();
    if (inserted === undefined) return;
    await this.auditTask(tx, inserted, 'housekeeping.task.created', {
      kind: { after: 'checkout' },
      status: { after: 'open' },
    });
    await this.setStatusIn(tx, stay.property_id, stay.assigned_room_id, 'dirty');
  }

  // ---------------------------------------------------------------- lost and found

  async listLostItems(propertyId: string, status: string | null): Promise<LostItemView[]> {
    requirePermission('housekeeping:read', { propertyId });
    return this.tx(async (tx) => {
      let q = tx.db
        .selectFrom('app.hk_lost_item')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId);
      if (status !== null) q = q.where('status', '=', status as ItemRow['status']);
      return (await q.orderBy('found_at', 'desc').limit(500).execute()).map(itemView);
    });
  }

  async logLostItem(
    propertyId: string,
    input: { room_id: string | null; location: string | null; description: string },
  ): Promise<LostItemView> {
    requirePermission('housekeeping:lost_found:manage', { propertyId });
    if (input.room_id === null && input.location === null)
      throw new ValidationError([
        { path: 'location', message: 'a room or a location is required' },
      ]);
    if (input.room_id !== null) await this.requireRoom(propertyId, input.room_id);
    return this.tx(async (tx) => {
      const row = await tx.db
        .insertInto('app.hk_lost_item')
        .values({
          id: uuidv7(),
          organization_id: tx.context.tenant.organizationId,
          property_id: propertyId,
          room_id: input.room_id,
          location: input.location,
          description: input.description,
          status: 'stored',
          created_by: tx.context.actor.id,
          updated_by: tx.context.actor.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.auditItem(tx, row, 'housekeeping.lost_item.logged', {
        status: { after: 'stored' },
      });
      return itemView(row);
    });
  }

  async resolveLostItem(
    propertyId: string,
    id: string,
    expectedVersion: number,
    outcome: 'returned' | 'disposed',
    note: string,
  ): Promise<LostItemView> {
    requirePermission('housekeeping:lost_found:manage', { propertyId });
    return this.tx(async (tx) => {
      const item = await tx.db
        .selectFrom('app.hk_lost_item')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (item === undefined) throw new NotFoundError();
      if (item.version !== expectedVersion) throw new VersionConflictError(item.version);
      if (item.status !== 'stored')
        throw new StateConflictError(`housekeeping.item_${item.status}`);
      const updated = await tx.db
        .updateTable('app.hk_lost_item')
        .set({
          status: outcome,
          outcome_note: note,
          version: item.version + 1,
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        })
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.auditItem(tx, updated, 'housekeeping.lost_item.resolved', {
        status: { before: 'stored', after: outcome },
      });
      return itemView(updated);
    });
  }

  // ---------------------------------------------------------------- internals

  private async requireRoom(propertyId: string, roomId: string): Promise<void> {
    const room = await this.inventory.roomInfo(propertyId, roomId);
    if (room === null) throw new ValidationError([{ path: 'room_id', message: 'unknown room' }]);
  }

  /** A housekeeper works only on tasks assigned to them (or unassigned); supervisors on any. */
  private requireWorker(propertyId: string, t: TaskRow, actorId: string): void {
    if (
      t.assigned_to !== null &&
      t.assigned_to !== actorId &&
      !allowed('housekeeping:task:assign', propertyId)
    )
      throw new StateConflictError('housekeeping.task_assigned_to_someone_else');
  }

  private async setStatusIn(
    tx: Tx,
    propertyId: string,
    roomId: string,
    status: RoomStatus,
  ): Promise<RoomStatusView> {
    const before = await tx.db
      .selectFrom('app.hk_room_status')
      .select(['status'])
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('room_id', '=', roomId)
      .forUpdate()
      .executeTakeFirst();
    const row = await tx.db
      .insertInto('app.hk_room_status')
      .values({
        organization_id: tx.context.tenant.organizationId,
        property_id: propertyId,
        room_id: roomId,
        status,
        updated_by: tx.context.actor.id,
      })
      .onConflict((oc) =>
        oc.columns(['organization_id', 'property_id', 'room_id']).doUpdateSet((eb) => ({
          status,
          version: eb('app.hk_room_status.version', '+', 1),
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        })),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
    await appendAudit(tx, HOUSEKEEPING_MANIFEST, {
      table: 'app.hk_room_status',
      action: 'housekeeping.room_status.changed',
      entityType: 'room',
      entityId: roomId,
      entityVersion: null,
      propertyId,
      changes: { status: { before: before?.status ?? 'clean', after: status } },
    });
    await publishEvent(
      tx,
      RoomStatusChanged,
      { room_id: roomId, status, version: row.version },
      { propertyId },
    );
    return {
      room_id: roomId,
      status: row.status,
      version: row.version,
      updated_at: row.updated_at.toISOString(),
    };
  }

  private taskValues(
    tx: Tx,
    propertyId: string,
    t: {
      id: string;
      room_id: string;
      kind: TaskKind;
      business_date: string;
      reservation_id: string | null;
      notes: string | null;
      assigned_to: string | null;
    },
  ) {
    return {
      ...t,
      organization_id: tx.context.tenant.organizationId,
      property_id: propertyId,
      status: 'open' as TaskStatus,
      created_by: tx.context.actor.id,
      updated_by: tx.context.actor.id,
    };
  }

  private async insertTask(
    tx: Tx,
    propertyId: string,
    t: {
      id: string;
      room_id: string;
      kind: TaskKind;
      business_date: string;
      reservation_id: string | null;
      notes: string | null;
      assigned_to: string | null;
    },
  ): Promise<TaskRow> {
    const row = await tx.db
      .insertInto('app.hk_task')
      .values(this.taskValues(tx, propertyId, t))
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.auditTask(tx, row, 'housekeeping.task.created', {
      kind: { after: row.kind },
      status: { after: 'open' },
      assigned_to: { after: row.assigned_to },
    });
    return row;
  }

  private async lockTask(
    tx: Tx,
    propertyId: string,
    taskId: string,
    expectedVersion: number,
  ): Promise<TaskRow> {
    const t = await tx.db
      .selectFrom('app.hk_task')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('id', '=', taskId)
      .forUpdate()
      .executeTakeFirst();
    if (t === undefined) throw new NotFoundError();
    if (t.version !== expectedVersion) throw new VersionConflictError(t.version);
    return t;
  }

  private change(
    propertyId: string,
    taskId: string,
    expectedVersion: number,
    from: readonly TaskStatus[],
    values: Partial<TaskRow>,
    action: string,
  ): Promise<TaskView> {
    return this.tx(async (tx) => {
      const t = await this.lockTask(tx, propertyId, taskId, expectedVersion);
      if (!from.includes(t.status)) throw new StateConflictError(`housekeeping.task_${t.status}`);
      return taskView(await this.update(tx, t, values, action));
    });
  }

  private async update(
    tx: Tx,
    t: TaskRow,
    values: Partial<TaskRow>,
    action: string,
  ): Promise<TaskRow> {
    const updated = await tx.db
      .updateTable('app.hk_task')
      .set({
        ...values,
        version: t.version + 1,
        updated_at: new Date(),
        updated_by: tx.context.actor.id,
      })
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('id', '=', t.id)
      .where('version', '=', t.version)
      .returningAll()
      .executeTakeFirst();
    if (updated === undefined) throw new VersionConflictError();
    const diff: Record<string, { before: unknown; after: unknown }> = {};
    for (const key of ['status', 'assigned_to', 'notes'] as const)
      if (updated[key] !== t[key]) diff[key] = { before: t[key], after: updated[key] };
    await this.auditTask(tx, updated, action, diff);
    return updated;
  }

  private auditTask(
    tx: Tx,
    t: TaskRow,
    action: string,
    changes: Record<string, { before?: unknown; after?: unknown }>,
  ) {
    return appendAudit(tx, HOUSEKEEPING_MANIFEST, {
      table: 'app.hk_task',
      action,
      entityType: 'housekeeping_task',
      entityId: t.id,
      entityVersion: t.version,
      propertyId: t.property_id,
      changes,
    });
  }

  private auditItem(
    tx: Tx,
    i: ItemRow,
    action: string,
    changes: Record<string, { before?: unknown; after?: unknown }>,
  ) {
    return appendAudit(tx, HOUSEKEEPING_MANIFEST, {
      table: 'app.hk_lost_item',
      action,
      entityType: 'lost_item',
      entityId: i.id,
      entityVersion: i.version,
      propertyId: i.property_id,
      changes,
    });
  }

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction<HousekeepingTables, T>(HOUSEKEEPING_MANIFEST, work);
  }
}
