import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadConfig } from '../../src/config/app-config.js';
import { uuidv7 } from '../../src/kernel/ids.js';
import { WorkerRuntime } from '../../src/platform/worker/worker-runtime.js';
import {
  call,
  provisionTenant,
  startHarness,
  token,
  type Harness,
} from '../support/http-harness.js';

/**
 * O2 Housekeeping (module map O2): checkout tasks and dirty rooms from B2 events (once, under
 * repeated delivery), stayover generation, task lifecycle with version checks and concurrency,
 * inspection approve/reject, housekeeper restrictions, lost and found, tenant isolation.
 */
const urls = inject('hosDb');
let h: Harness;
let admin: pg.Pool;
const P = uuidv7();
let orgA: string;
let adminA: string;
let adminB: string;
let std: string;
let plan: string;
let guestId: string;
const rooms: string[] = [];
const base = () => `/v1/organizations/${orgA}/properties/${P}`;
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

interface Task {
  id: string;
  room_id: string;
  kind: string;
  status: string;
  version: number;
  assigned_to: string | null;
  code?: string;
}
interface Board {
  statuses: { room_id: string; status: string }[];
  tasks: Task[];
}

async function drain(): Promise<void> {
  const w = new WorkerRuntime(
    loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: urls.api,
      WORKER_DATABASE_URL: urls.worker,
      RELAY_DATABASE_URL: urls.relay,
      SECLOG_DATABASE_URL: urls.seclog,
      HOS_CELL_ID: 'test-cell',
      LOG_LEVEL: 'error',
    }),
  );
  try {
    for (let i = 0; i < 30; i += 1) {
      const pass = await w.tick();
      if (pass.relayed === 0 && pass.handled === 0) return;
    }
  } finally {
    await w.stop();
  }
}
async function stay(room: number, checkOut: boolean): Promise<string> {
  const r = await call<{ id: string; version: number }>(h, 'POST', `${base()}/reservations`, {
    token: adminA,
    body: {
      guest_id: guestId,
      room_type_id: std,
      rate_plan_id: plan,
      arrival: day(0),
      departure: day(1),
      adults: 1,
      source: 'phone',
    },
  });
  const a = await call<{ version: number }>(
    h,
    'POST',
    `${base()}/reservations/${r.body.id}/room-assignment`,
    {
      token: adminA,
      body: { room_id: rooms[room] },
      headers: { 'if-match': `"${r.body.version}"` },
    },
  );
  const i = await call<{ version: number }>(
    h,
    'POST',
    `${base()}/reservations/${r.body.id}/check-in`,
    {
      token: adminA,
      headers: { 'if-match': `"${a.body.version}"` },
    },
  );
  if (checkOut)
    await call(h, 'POST', `${base()}/reservations/${r.body.id}/check-out`, {
      token: adminA,
      headers: { 'if-match': `"${i.body.version}"` },
    });
  return r.body.id;
}
const board = async () =>
  (await call<Board>(h, 'GET', `${base()}/housekeeping/board?date=${day(0)}`, { token: adminA }))
    .body;
const act = (
  taskId: string,
  action: string,
  version: number,
  body?: unknown,
  tokenValue = adminA,
) =>
  call<Task>(h, 'POST', `${base()}/housekeeping/tasks/${taskId}/${action}`, {
    token: tokenValue,
    headers: { 'if-match': `"${version}"` },
    ...(body !== undefined ? { body } : {}),
  });

beforeAll(async () => {
  h = await startHarness(urls);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(h, [P], 'hk-admin-a'));
  ({ adminToken: adminB } = await provisionTenant(h, [uuidv7()], 'hk-admin-b'));
  std = (
    await call<{ id: string }>(h, 'POST', `${base()}/room-types`, {
      token: adminA,
      body: { code: 'STD', name: 'Standard', max_occupancy: 2 },
    })
  ).body.id;
  for (let i = 1; i <= 6; i += 1)
    rooms.push(
      (
        await call<{ id: string }>(h, 'POST', `${base()}/rooms`, {
          token: adminA,
          body: { room_type_id: std, number: `3${i}` },
        })
      ).body.id,
    );
  plan = (
    await call<{ id: string }>(h, 'POST', `${base()}/rate-plans`, {
      token: adminA,
      body: { code: 'BAR', name: 'BAR', currency: 'INR' },
    })
  ).body.id;
  await call(h, 'PUT', `${base()}/rates`, {
    token: adminA,
    body: { rate_plan_id: plan, room_type_id: std, from: day(-2), to: day(5), amount: '3000' },
  });
  guestId = (
    await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/guests`, {
      token: adminA,
      body: { given_name: 'Hk', family_name: 'Guest' },
    })
  ).body.id;
});
afterAll(async () => {
  await admin.end();
  await h.close();
});

describe('Housekeeping', () => {
  it('check-out makes the room dirty with one checkout task, even under repeated delivery', async () => {
    await stay(0, true);
    await drain();
    await drain();
    const b = await board();
    expect(b.statuses.find((s) => s.room_id === rooms[0])?.status).toBe('dirty');
    expect(b.tasks.filter((t) => t.room_id === rooms[0] && t.kind === 'checkout')).toHaveLength(1);
  });

  it('task lifecycle: start → complete (room clean) → reject (dirty, reopened) → complete → approve (inspected)', async () => {
    const task = (await board()).tasks.find((t) => t.room_id === rooms[0]);
    if (task === undefined) throw new Error('no task');
    const started = await act(task.id, 'start', task.version);
    expect(started.body.status).toBe('in_progress');
    const [a, b] = await Promise.all([
      act(task.id, 'complete', started.body.version, {}),
      act(task.id, 'complete', started.body.version, {}),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const done = a.status === 200 ? a.body : b.body;
    expect((await board()).statuses.find((s) => s.room_id === rooms[0])?.status).toBe('clean');
    const rejected = await act(task.id, 'inspect', done.version, {
      result: 'rejected',
      notes: 'Bathroom not done',
    });
    expect(rejected.body.status).toBe('open');
    expect((await board()).statuses.find((s) => s.room_id === rooms[0])?.status).toBe('dirty');
    const again = await act(task.id, 'complete', rejected.body.version, { notes: 'Redone' });
    const approved = await act(task.id, 'inspect', again.body.version, { result: 'approved' });
    expect(approved.body.status).toBe('inspected');
    expect((await board()).statuses.find((s) => s.room_id === rooms[0])?.status).toBe('inspected');
    const audit = await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit.audit_record WHERE entity_id = $1 AND action LIKE 'housekeeping.task.%'",
      [task.id],
    );
    expect(audit.rows[0]?.n).toBeGreaterThanOrEqual(6);
  });

  it('stayover tasks are generated once per in-house room; deep cleans are created manually', async () => {
    await stay(1, false);
    const first = await call<{ created: number }>(
      h,
      'POST',
      `${base()}/housekeeping/stayover-tasks`,
      { token: adminA, body: { date: day(0) } },
    );
    const second = await call<{ created: number }>(
      h,
      'POST',
      `${base()}/housekeeping/stayover-tasks`,
      { token: adminA, body: { date: day(0) } },
    );
    expect(first.body.created).toBeGreaterThanOrEqual(1);
    expect(second.body.created).toBe(0);
    const deep = await call<Task>(h, 'POST', `${base()}/housekeeping/tasks`, {
      token: adminA,
      body: { room_id: rooms[2], kind: 'deep_clean', business_date: day(0) },
    });
    expect(deep.status).toBe(201);
    const dup = await call<Task>(h, 'POST', `${base()}/housekeeping/tasks`, {
      token: adminA,
      body: { room_id: rooms[2], kind: 'deep_clean', business_date: day(0) },
    });
    expect(dup.body.code).toBe('housekeeping.task_exists');
  });

  it('a housekeeper works only their own tasks and cannot inspect', async () => {
    const role = await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/roles`, {
      token: adminA,
      body: {
        code: 'housekeeper',
        name: 'Housekeeper',
        permissions: ['housekeeping:read', 'housekeeping:task:work'],
      },
    });
    const invited = await call<{ user: { id: string }; invitation: { token: string } }>(
      h,
      'POST',
      `/v1/organizations/${orgA}/users`,
      {
        token: adminA,
        body: { display_name: 'maria', realm: 'hotel_employee' },
      },
    );
    const maria = await token(h.staff, 'maria-hk');
    await call(h, 'POST', `/v1/organizations/${orgA}/invitations/accept`, {
      token: maria,
      body: { token: invited.body.invitation.token },
    });
    await call(h, 'POST', `/v1/organizations/${orgA}/role-assignments`, {
      token: adminA,
      body: {
        user_id: invited.body.user.id,
        role_id: role.body.id,
        scope_property_id: P,
        scope_department_id: null,
      },
    });
    const mine = await call<Task>(h, 'POST', `${base()}/housekeeping/tasks`, {
      token: adminA,
      body: {
        room_id: rooms[3],
        kind: 'deep_clean',
        business_date: day(0),
        assigned_to: invited.body.user.id,
      },
    });
    const other = await call<Task>(h, 'POST', `${base()}/housekeeping/tasks`, {
      token: adminA,
      body: { room_id: rooms[4], kind: 'deep_clean', business_date: day(0), assigned_to: uuidv7() },
    });
    const list = await call<{ data: Task[] }>(h, 'GET', `${base()}/housekeeping/my-tasks`, {
      token: maria,
    });
    expect(list.body.data.map((t) => t.id)).toEqual([mine.body.id]);
    expect((await act(other.body.id, 'start', other.body.version, undefined, maria)).status).toBe(
      409,
    );
    const done = await act(mine.body.id, 'complete', mine.body.version, {}, maria);
    expect(done.status).toBe(200);
    expect(
      (await act(mine.body.id, 'inspect', done.body.version, { result: 'approved' }, maria)).status,
    ).toBe(403);
  });

  it('lost and found: logged, resolved once with a note; another organization sees nothing', async () => {
    const item = await call<{ id: string; version: number }>(
      h,
      'POST',
      `${base()}/lost-and-found`,
      {
        token: adminA,
        body: { room_id: rooms[0], description: 'Black phone charger' },
      },
    );
    expect(item.status).toBe(201);
    expect(
      (
        await call(h, 'POST', `${base()}/lost-and-found`, {
          token: adminA,
          body: { description: 'Nowhere' },
        })
      ).status,
    ).toBe(400);
    const resolved = await call<{ status: string }>(
      h,
      'POST',
      `${base()}/lost-and-found/${item.body.id}/resolve`,
      {
        token: adminA,
        body: { outcome: 'returned', note: 'Collected by guest at front desk' },
        headers: { 'if-match': `"${item.body.version}"` },
      },
    );
    expect(resolved.body.status).toBe('returned');
    expect((await call(h, 'GET', `${base()}/lost-and-found`, { token: adminB })).status).toBe(404);
    expect(
      (await call(h, 'GET', `${base()}/housekeeping/board?date=${day(0)}`, { token: adminB }))
        .status,
    ).toBe(404);
  });
});
