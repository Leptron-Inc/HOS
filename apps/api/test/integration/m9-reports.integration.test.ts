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
 * M9 Reports & Analytics: read models filled from B2, F1, M5, O2 and B3 events (once, under repeated
 * delivery), occupancy / ADR / RevPAR, revenue with reversals and allowances, payments with refunds,
 * housekeeping and guest reports checked against hand-computed figures; the dashboard; access that
 * follows the permissions of the underlying data; CSV export; saved report definitions; isolation.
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

interface Report {
  report: string;
  from: string;
  to: string;
  currency: string | null;
  warnings: string[];
  kpi_versions: Record<string, number>;
  columns: string[];
  rows: Record<string, string | number | null>[];
  totals: Record<string, string | number | null>;
  data_as_of: string | null;
  code?: string;
}
interface Folio {
  id: string;
  version: number;
  postings: { id: string; kind: string; amount: string }[];
}
interface Dashboard {
  business_date: string;
  sections: Record<string, Record<string, unknown>>;
  omitted: string[];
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
    for (let i = 0; i < 40; i += 1) {
      const pass = await w.tick();
      if (pass.relayed === 0 && pass.handled === 0) return;
    }
  } finally {
    await w.stop();
  }
}

async function book(arrival: number, departure: number): Promise<{ id: string; version: number }> {
  const r = await call<{ id: string; version: number }>(h, 'POST', `${base()}/reservations`, {
    token: adminA,
    body: {
      guest_id: guestId,
      room_type_id: std,
      rate_plan_id: plan,
      arrival: day(arrival),
      departure: day(departure),
      adults: 1,
      source: 'phone',
    },
  });
  expect(r.status).toBe(201);
  return r.body;
}
async function checkIn(reservation: { id: string; version: number }, room: number) {
  const a = await call<{ version: number }>(
    h,
    'POST',
    `${base()}/reservations/${reservation.id}/room-assignment`,
    {
      token: adminA,
      body: { room_id: rooms[room] },
      headers: { 'if-match': `"${reservation.version}"` },
    },
  );
  const i = await call<{ version: number }>(
    h,
    'POST',
    `${base()}/reservations/${reservation.id}/check-in`,
    { token: adminA, headers: { 'if-match': `"${a.body.version}"` } },
  );
  return i.body.version;
}
const folioOf = async (reservationId: string) =>
  (await call<Folio>(h, 'GET', `${base()}/reservations/${reservationId}/folio`, { token: adminA }))
    .body;
const report = (name: string, from = day(0), to = day(0), as = adminA) =>
  call<Report>(h, 'GET', `${base()}/reports/${name}?from=${from}&to=${to}`, { token: as });

let folioA: Folio;
let paymentA: string;

beforeAll(async () => {
  h = await startHarness(urls);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(h, [P], 'rpt-admin-a'));
  ({ adminToken: adminB } = await provisionTenant(h, [uuidv7()], 'rpt-admin-b'));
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
          body: { room_type_id: std, number: `4${i}` },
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
      body: { given_name: 'Rpt', family_name: 'Guest' },
    })
  ).body.id;

  // The day: A stays one more night, B is in house for two nights, C arrives and leaves today,
  // D arrives tomorrow (not occupied today).
  const a = await book(0, 1);
  const b = await book(0, 2);
  const c = await book(0, 1);
  await book(1, 2);
  await checkIn(a, 0);
  await checkIn(b, 1);
  const cVersion = await checkIn(c, 2);
  folioA = await folioOf(a.id);
  const folioB = await folioOf(b.id);
  await folioOf(c.id);
  await call(h, 'POST', `${base()}/reservations/${c.id}/check-out`, {
    token: adminA,
    headers: { 'if-match': `"${cVersion}"` },
  });

  // Other charges and corrections: a charge that is reversed (nets to zero) and an allowance.
  const charge = await call<{ id: string }>(h, 'POST', `${base()}/folios/${folioA.id}/postings`, {
    token: adminA,
    body: { kind: 'charge', description: 'Minibar', amount: '500' },
  });
  await call(h, 'POST', `${base()}/folios/${folioA.id}/postings/${charge.body.id}/reverse`, {
    token: adminA,
    body: { reason: 'Posted to the wrong room' },
  });
  await call(h, 'POST', `${base()}/folios/${folioB.id}/postings`, {
    token: adminA,
    body: { kind: 'allowance', description: 'Noise', amount: '200', reason: 'Guest complaint' },
  });

  // Payments: cash 3000 (the room charge, all that is owed on this folio; overpayment is refused), then a refund of 500.
  const cash = await call<{ id: string }>(h, 'POST', `${base()}/folios/${folioA.id}/payments`, {
    token: adminA,
    body: { method: 'cash', amount: '3000', reference: 'R-1' },
  });
  paymentA = cash.body.id;
  await call(h, 'POST', `${base()}/payments/${paymentA}/refunds`, {
    token: adminA,
    body: { amount: '500', reason: 'Goodwill' },
  });

  // Housekeeping: C's checkout task is completed and inspected.
  await drain();
  const tasks = (
    await call<{ tasks: { id: string; kind: string; version: number }[] }>(
      h,
      'GET',
      `${base()}/housekeeping/board?date=${day(0)}`,
      { token: adminA },
    )
  ).body.tasks;
  const task = tasks.find((t) => t.kind === 'checkout');
  if (task === undefined) throw new Error('no checkout task');
  const done = await call<{ version: number }>(
    h,
    'POST',
    `${base()}/housekeeping/tasks/${task.id}/complete`,
    { token: adminA, headers: { 'if-match': `"${task.version}"` }, body: {} },
  );
  await call(h, 'POST', `${base()}/housekeeping/tasks/${task.id}/inspect`, {
    token: adminA,
    headers: { 'if-match': `"${done.body.version}"` },
    body: { result: 'approved' },
  });
  await drain();
  await drain(); // repeated delivery must not change anything
});
afterAll(async () => {
  await admin.end();
  await h.close();
});

describe('Occupancy, ADR and RevPAR', () => {
  it('matches the hand-computed figures and records KPI definition versions', async () => {
    const r = await report('occupancy');
    expect(r.status).toBe(200);
    expect(r.body.currency).toBe('INR');
    expect(r.body.rows).toHaveLength(1);
    expect(r.body.rows[0]).toEqual({
      date: day(0),
      rooms_available: 6,
      rooms_occupied: 3,
      occupancy_pct: '50.00',
      room_revenue: '9000.00',
      adr: '3000.00',
      revpar: '1500.00',
    });
    expect(r.body.totals).toMatchObject({ rooms_occupied: 3, occupancy_pct: '50.00' });
    expect(r.body.kpi_versions).toMatchObject({ occupancy_pct: 1, adr: 1, revpar: 1 });
    expect(r.body.data_as_of).not.toBeNull();
  });

  it('counts tomorrow as a night only for stays still in house, never for future bookings', async () => {
    const r = await report('occupancy', day(0), day(1));
    expect(r.body.rows.map((x) => x.rooms_occupied)).toEqual([3, 0]);
  });

  it('refuses an invalid or oversized period', async () => {
    expect((await report('occupancy', day(1), day(0))).status).toBe(400);
    expect((await report('occupancy', '2026-02-30', day(0))).status).toBe(400);
    expect((await report('occupancy', day(-400), day(0))).status).toBe(400);
    expect((await report('unknown')).status).toBe(400);
  });
});

describe('Revenue', () => {
  it('nets reversals into the bucket of the posting they reverse, and shows allowances', async () => {
    const r = await report('revenue');
    expect(r.body.rows[0]).toEqual({
      date: day(0),
      room_revenue: '9000.00',
      other_charges: '0.00',
      allowances: '-200.00',
      total_revenue: '8800.00',
    });
    expect(r.body.currency).toBe('INR');
    expect(r.body.warnings).toEqual([]);
  });
});

describe('Payments', () => {
  it('reports captured, refunded and net by method', async () => {
    const r = await report('payments');
    expect(r.body.rows).toEqual([
      { date: day(0), method: 'cash', captured: '3000.00', refunded: '500.00', net: '2500.00' },
    ]);
    expect(r.body.totals).toMatchObject({
      captured: '3000.00',
      refunded: '500.00',
      net: '2500.00',
    });
  });
});

describe('Housekeeping and guests', () => {
  it('counts completed tasks and inspections once', async () => {
    const r = await report('housekeeping');
    expect(r.body.totals).toMatchObject({
      tasks_completed: 1,
      checkout_tasks: 1,
      inspections_approved: 1,
      inspections_rejected: 0,
    });
  });

  it('counts arrivals, arrivals handled and new profiles', async () => {
    const r = await report('guests', day(0), day(1));
    expect(r.body.rows[0]).toMatchObject({
      date: day(0),
      reservations_arriving: 3,
      arrived: 3,
      cancelled: 0,
    });
    expect(r.body.rows[1]).toMatchObject({ date: day(1), reservations_arriving: 1, arrived: 0 });
    expect(Number(r.body.totals.new_profiles)).toBeGreaterThanOrEqual(1);
  });
});

describe('Dashboard and the KPI catalogue', () => {
  it('shows today across modules', async () => {
    const d = await call<Dashboard>(h, 'GET', `${base()}/dashboards/property`, { token: adminA });
    expect(d.status).toBe(200);
    expect(d.body.omitted).toEqual([]);
    expect(d.body.sections.stays).toEqual({ arrivals: 3, departures: 0, in_house: 2 });
    expect(d.body.sections.occupancy).toEqual({
      rooms_available: 6,
      rooms_occupied: 3,
      occupancy_pct: '50.00',
    });
    expect(d.body.sections.revenue).toMatchObject({
      room_revenue: '9000.00',
      total_revenue: '8800.00',
      adr: '3000.00',
      revpar: '1500.00',
    });
    expect(d.body.sections.payments).toMatchObject({ captured: '3000.00', net: '2500.00' });
    expect(d.body.sections.housekeeping).toMatchObject({
      rooms_dirty: 0,
      tasks_completed_today: 1,
    });
  });

  it('lists the KPI definitions with their versions', async () => {
    const k = await call<{ data: { code: string; version: number; definition: string }[] }>(
      h,
      'GET',
      `${base()}/reports/kpis`,
      { token: adminA },
    );
    expect(k.body.data.map((x) => x.code)).toEqual(
      expect.arrayContaining(['occupancy_pct', 'adr', 'revpar', 'room_revenue']),
    );
    expect(k.body.data.every((x) => x.version >= 1 && x.definition.length > 20)).toBe(true);
  });
});

describe('Access follows the permissions of the underlying data', () => {
  let limited: string;
  it('a housekeeping-only user reads the housekeeping report and a reduced dashboard, nothing else', async () => {
    const role = await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/roles`, {
      token: adminA,
      body: {
        code: 'hklead',
        name: 'Housekeeping lead',
        permissions: ['housekeeping:read'],
      },
    });
    expect(role.status, JSON.stringify(role.body)).toBe(201);
    const invited = await call<{ user: { id: string }; invitation: { token: string } }>(
      h,
      'POST',
      `/v1/organizations/${orgA}/users`,
      { token: adminA, body: { display_name: 'lead', realm: 'hotel_employee' } },
    );
    limited = await token(h.staff, 'rpt-hk-lead');
    await call(h, 'POST', `/v1/organizations/${orgA}/invitations/accept`, {
      token: limited,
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
    const first = await report('housekeeping', day(0), day(0), limited);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    for (const name of ['occupancy', 'revenue', 'payments', 'guests'])
      expect((await report(name, day(0), day(0), limited)).status).toBe(403);
    const d = await call<Dashboard>(h, 'GET', `${base()}/dashboards/property`, { token: limited });
    expect(d.status).toBe(200);
    expect(Object.keys(d.body.sections)).toEqual(['housekeeping']);
    expect(d.body.omitted).toEqual(
      expect.arrayContaining(['stays', 'occupancy', 'revenue', 'payments']),
    );
    const create = await call(h, 'POST', `${base()}/report-definitions`, {
      token: limited,
      body: { name: 'Nope', report: 'housekeeping', period_days: 7, period_end: 'today' },
    });
    expect(create.status).toBe(403);
  });

  it('another organization cannot read this property’s reports', async () => {
    expect((await report('revenue', day(0), day(0), adminB)).status).toBe(404);
    expect((await call(h, 'GET', `${base()}/dashboards/property`, { token: adminB })).status).toBe(
      404,
    );
  });
});

describe('Export', () => {
  it('returns CSV with a header, the rows and a total row', async () => {
    const response = await fetch(
      `${h.baseUrl}${base()}/reports/revenue?from=${day(0)}&to=${day(0)}&format=csv`,
      { headers: { authorization: `Bearer ${adminA}` } },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/csv');
    expect(response.headers.get('content-disposition')).toContain('revenue-');
    const lines = (await response.text()).trim().split('\r\n');
    expect(lines[0]).toBe('date,room_revenue,other_charges,allowances,total_revenue');
    expect(lines[1]).toBe(`${day(0)},9000.00,0.00,-200.00,8800.00`);
    expect(lines[2]).toBe('total,9000.00,0.00,-200.00,8800.00');
  });
});

describe('Saved report definitions', () => {
  it('create once, run, list, archive with a version check, and refuse a run after archiving', async () => {
    const key = uuidv7();
    const body = {
      name: 'Last week occupancy',
      report: 'occupancy',
      period_days: 7,
      period_end: 'today',
    };
    const created = await call<{ id: string; version: number; code?: string }>(
      h,
      'POST',
      `${base()}/report-definitions`,
      { token: adminA, body, idempotencyKey: key },
    );
    expect(created.status).toBe(201);
    const replay = await call<{ id: string }>(h, 'POST', `${base()}/report-definitions`, {
      token: adminA,
      body,
      idempotencyKey: key,
    });
    expect(replay.body.id).toBe(created.body.id);
    const duplicate = await call<{ code?: string }>(h, 'POST', `${base()}/report-definitions`, {
      token: adminA,
      body,
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('reports.definition_name_taken');

    const run = await call<Report>(
      h,
      'GET',
      `${base()}/report-definitions/${created.body.id}/run`,
      { token: adminA },
    );
    expect(run.status).toBe(200);
    expect(run.body.report).toBe('occupancy');
    expect(run.body.to).toBe(day(0));
    expect(run.body.rows).toHaveLength(7);
    expect(run.body.rows.at(-1)).toMatchObject({ rooms_occupied: 3 });

    const list = await call<{ data: { id: string }[] }>(h, 'GET', `${base()}/report-definitions`, {
      token: adminA,
    });
    expect(list.body.data.map((d) => d.id)).toContain(created.body.id);

    const stale = await call(h, 'POST', `${base()}/report-definitions/${created.body.id}/archive`, {
      token: adminA,
      headers: { 'if-match': '"99"' },
    });
    expect(stale.status).toBe(409);
    const archived = await call(
      h,
      'POST',
      `${base()}/report-definitions/${created.body.id}/archive`,
      { token: adminA, headers: { 'if-match': `"${created.body.version}"` } },
    );
    expect(archived.status).toBe(200);
    const after = await call<{ code?: string }>(
      h,
      'GET',
      `${base()}/report-definitions/${created.body.id}/run`,
      { token: adminA },
    );
    expect(after.status).toBe(409);
    const reused = await call(h, 'POST', `${base()}/report-definitions`, {
      token: adminA,
      body: { ...body },
    });
    expect(reused.status).toBe(201); // the name is free again once archived
  });
});

describe('Read models', () => {
  it('hold one row per source fact after repeated delivery', async () => {
    const rows = async (table: string) =>
      (
        await admin.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM app.${table} WHERE organization_id = $1`,
          [orgA],
        )
      ).rows[0]?.n;
    expect(await rows('rpt_stay')).toBe(4);
    // 3 room charges, the reversed minibar charge and its reversal, and one allowance.
    expect(await rows('rpt_posting')).toBe(6);
    expect(await rows('rpt_payment_event')).toBe(2);
    expect(await rows('rpt_hk_event')).toBe(2);
  });
});
