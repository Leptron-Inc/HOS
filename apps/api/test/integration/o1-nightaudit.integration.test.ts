import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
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
 * Night audit and the business day (O1; TQ-04, founder decision 2026-12-01: option B). A property trades
 * on a business date the hotel advances by closing the day; the date may lag the calendar date and is
 * never advanced by the clock. Reservations, folios, payments and reports all use it.
 */
const urls = inject('hosDb');
let h: Harness;
let admin: pg.Pool;
const P = uuidv7();
let orgA: string;
let adminA: string;
let guestId: string;
let std: string;
let plan: string;
let roomIndex = 0;
const roomIds: string[] = [];
const base = () => `/v1/organizations/${orgA}/properties/${P}`;
const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const realToday = new Date().toISOString().slice(0, 10); // the property runs on UTC
const ifMatch = (v: number) => ({ 'if-match': `"${v}"` });

interface Res {
  id: string;
  version: number;
  status: string;
  code?: string;
}
interface Folio {
  id: string;
  version: number;
  postings: { kind: string; business_date: string; amount: string }[];
  summary: { balance: string };
}
interface Status {
  business_date: string;
  calendar_date: string;
  mode: string;
  days_behind_calendar: number;
  can_close: boolean;
  blockers: string[];
  arrivals_pending: { reservation_id: string; confirmation_code: string }[];
  departures_overdue: { reservation_id: string }[];
  in_house: number;
  next_business_date: string;
}
interface Closed {
  closed_date: string;
  next_business_date: string;
  no_shows_marked: number;
  summary: Record<string, unknown> | null;
  code?: string;
}

const status = async (tokenValue = adminA) =>
  (await call<Status>(h, 'GET', `${base()}/front-desk/night-audit`, { token: tokenValue })).body;
const close = (
  body: Record<string, unknown>,
  tokenValue = adminA,
  key = uuidv7(),
): Promise<{ status: number; body: Closed }> =>
  call<Closed>(h, 'POST', `${base()}/front-desk/night-audit/close`, {
    token: tokenValue,
    body,
    idempotencyKey: key,
  });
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
const book = (body: Record<string, unknown>) =>
  call<Res>(h, 'POST', `${base()}/reservations`, {
    token: adminA,
    body: {
      guest_id: guestId,
      room_type_id: std,
      rate_plan_id: plan,
      adults: 1,
      source: 'phone',
      ...body,
    },
  });
async function stay(arrival: string, nights: number, checkIn: boolean): Promise<Res> {
  const r = await book({ arrival, departure: addDays(arrival, nights) });
  expect(r.body.status).toBe('confirmed');
  const a = await call<Res>(h, 'POST', `${base()}/reservations/${r.body.id}/room-assignment`, {
    token: adminA,
    body: { room_id: roomIds[roomIndex++] },
    headers: ifMatch(r.body.version),
  });
  expect(a.status).toBe(200);
  if (!checkIn) return a.body;
  const c = await call<Res>(h, 'POST', `${base()}/reservations/${r.body.id}/check-in`, {
    token: adminA,
    headers: ifMatch(a.body.version),
  });
  expect(c.status).toBe(200);
  return c.body;
}
const folioOf = async (id: string) =>
  (await call<Folio>(h, 'GET', `${base()}/reservations/${id}/folio`, { token: adminA })).body;

beforeAll(async () => {
  h = await startHarness(urls);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(h, [P], 'audit-admin'));
  std = (
    await call<{ id: string }>(h, 'POST', `${base()}/room-types`, {
      token: adminA,
      body: { code: 'STD', name: 'Standard', max_occupancy: 2 },
    })
  ).body.id;
  for (let i = 1; i <= 12; i += 1)
    roomIds.push(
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
    body: {
      rate_plan_id: plan,
      room_type_id: std,
      from: addDays(realToday, -5),
      to: addDays(realToday, 30),
      amount: '5000',
    },
  });
  guestId = (
    await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/guests`, {
      token: adminA,
      body: { given_name: 'Night', family_name: 'Audit' },
    })
  ).body.id;
});
afterAll(async () => {
  vi.useRealTimers();
  await admin.end();
  await h.close();
});

describe('The business day', () => {
  let guestStay: Res; // in house through the audit
  let noShowStay: Res; // due to arrive today and does not

  it('before any close the property trades on its calendar date', async () => {
    const s = await status();
    expect(s).toMatchObject({
      mode: 'calendar',
      business_date: realToday,
      calendar_date: realToday,
      days_behind_calendar: 0,
      can_close: true,
      blockers: [],
    });
  });

  it('arrivals still waiting block the close until they are marked no-shows', async () => {
    guestStay = await stay(realToday, 3, true);
    noShowStay = await stay(realToday, 1, false);
    const s = await status();
    expect(s.blockers).toEqual(['arrivals_pending']);
    expect(s.arrivals_pending.map((r) => r.reservation_id)).toEqual([noShowStay.id]);
    expect(s.in_house).toBe(1);
    const refused = await close({ business_date: realToday });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('frontdesk.arrivals_pending');
    expect((await status()).mode).toBe('calendar'); // nothing changed
  });

  it('a stale screen cannot close the wrong day', async () => {
    const r = await close({ business_date: addDays(realToday, -1), mark_no_shows: true });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('frontdesk.business_date_changed');
  });

  it('closing marks the no-show, advances the business date once, charges the new night and writes the summary', async () => {
    // Payment before the close, so the day's figures have something to report.
    const f0 = await folioOf(guestStay.id);
    expect(
      (
        await call(h, 'POST', `${base()}/folios/${f0.id}/payments`, {
          token: adminA,
          body: { method: 'cash', amount: '2000' },
        })
      ).status,
    ).toBe(201);
    // The payment is captured; its folio posting follows through the worker. Until it has, the audit
    // refuses to close over the difference (a reconciliation blocker), which is shown here first.
    const blocked = await close({ business_date: realToday, mark_no_shows: true });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('frontdesk.payment_postings_mismatch');
    expect((await status()).business_date).toBe(realToday);
    await drain();
    const key = uuidv7();
    const closed = await close({ business_date: realToday, mark_no_shows: true }, adminA, key);
    expect(closed.status).toBe(201);
    expect(closed.body).toMatchObject({
      closed_date: realToday,
      next_business_date: addDays(realToday, 1),
      no_shows_marked: 1,
    });
    // The no-show is recorded; the in-house stay is untouched.
    const ns = await call<Res>(h, 'GET', `${base()}/reservations/${noShowStay.id}`, {
      token: adminA,
    });
    expect(ns.body.status).toBe('no_show');
    // The summary: payments from M5 and the day's postings.
    const summary = closed.body.summary as {
      arrivals: number;
      in_house_after_close: number;
      no_shows_marked: number;
      payments: { currency: string; captured: string; refunded: string }[];
      postings: { kind: string; amount: string }[];
    };
    expect(summary.no_shows_marked).toBe(1);
    expect(summary.in_house_after_close).toBe(1);
    expect(summary.payments).toEqual([
      { currency: 'INR', captured: '2000.0000', refunded: '0.0000' },
    ]);
    expect(summary.postings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'room_charge', amount: '5000.0000' }),
      ]),
    );
    // A replay with the same key does not advance again.
    const replay = await close({ business_date: realToday, mark_no_shows: true }, adminA, key);
    expect(replay.status).toBe(201);
    expect((await status()).business_date).toBe(addDays(realToday, 1));
    // Exactly one open day, and the two rows are in the database.
    const { rows } = await admin.query<{ business_date: string; status: string }>(
      'SELECT business_date::text, status FROM app.fd_business_day WHERE property_id = $1 ORDER BY business_date',
      [P],
    );
    expect(rows).toEqual([
      { business_date: realToday, status: 'closed' },
      { business_date: addDays(realToday, 1), status: 'open' },
    ]);
  });

  it('the new business date is the date for the rest of the system', async () => {
    const tomorrow = addDays(realToday, 1);
    const s = await status();
    expect(s).toMatchObject({
      mode: 'business_day',
      business_date: tomorrow,
      calendar_date: realToday,
      days_behind_calendar: -1, // the audit ran before midnight: the business date is ahead
      can_close: false,
    });
    // The front desk, the dashboard and the folio all show the new date.
    const desk = await call<{ date: string }>(h, 'GET', `${base()}/front-desk`, { token: adminA });
    expect(desk.body.date).toBe(tomorrow);
    // The in-house guest was charged for the new night, dated the new business date.
    const f = await folioOf(guestStay.id);
    expect(
      f.postings
        .filter((p) => p.kind === 'room_charge')
        .map((p) => p.business_date)
        .sort(),
    ).toEqual([realToday, tomorrow]);
    // A manual charge and a payment are dated the new business date.
    const charge = await call(h, 'POST', `${base()}/folios/${f.id}/postings`, {
      token: adminA,
      body: { kind: 'charge', description: 'Minibar', amount: '300' },
    });
    expect(charge.status).toBe(201);
    expect(
      (
        await call(h, 'POST', `${base()}/folios/${f.id}/payments`, {
          token: adminA,
          body: { method: 'cash', amount: '1000' },
        })
      ).status,
    ).toBe(201);
    await drain();
    const after = await folioOf(guestStay.id);
    // (The 2,000 paid before the close stays on the old date.)
    for (const p of after.postings.filter(
      (x) => x.kind === 'charge' || (x.kind === 'payment' && x.amount === '-1000.0000'),
    ))
      expect([p.kind, p.business_date]).toEqual([p.kind, tomorrow]);
    // Reports: the payment and the charge belong to the new business date, not to the clock's date.
    const rep = await call<{ rows: { date: string; captured: string }[] }>(
      h,
      'GET',
      `${base()}/reports/payments?from=${realToday}&to=${tomorrow}`,
      { token: adminA },
    );
    const byDate = Object.fromEntries(rep.body.rows.map((r) => [r.date, Number(r.captured)]));
    expect(byDate[tomorrow]).toBe(1000);
    expect(byDate[realToday]).toBe(2000);
    const dash = await call<{ business_date: string }>(h, 'GET', `${base()}/dashboards/property`, {
      token: adminA,
    });
    expect(dash.body.business_date).toBe(tomorrow);
  });

  it('arrivals follow the business date: tomorrow can check in now, the day after cannot', async () => {
    const tomorrow = addDays(realToday, 1);
    const due = await stay(tomorrow, 2, false);
    const ci = await call<Res>(h, 'POST', `${base()}/reservations/${due.id}/check-in`, {
      token: adminA,
      headers: ifMatch(due.version),
    });
    expect(ci.status).toBe(200);
    const later = await stay(addDays(realToday, 2), 1, false);
    const refused = await call<Res>(h, 'POST', `${base()}/reservations/${later.id}/check-in`, {
      token: adminA,
      headers: ifMatch(later.version),
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('reservation.arrival_in_future');
  });

  it('the day cannot be closed again until the calendar reaches it', async () => {
    const r = await close({ business_date: addDays(realToday, 1) });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('frontdesk.business_day_in_future');
  });

  it('history lists the closed day with its summary', async () => {
    const days = await call<{
      data: { business_date: string; status: string; summary: unknown }[];
    }>(h, 'GET', `${base()}/front-desk/night-audit/days`, { token: adminA });
    expect(days.body.data.map((d) => [d.business_date, d.status])).toEqual([
      [addDays(realToday, 1), 'open'],
      [realToday, 'closed'],
    ]);
    expect(days.body.data[1]?.summary).toMatchObject({ business_date: realToday });
  });
});

describe('The business date can lag the calendar date (a late audit)', () => {
  it('stays on the old date until the day is closed, however far the clock moves', async () => {
    // Two days later by the clock; nobody has run the audit since.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 2 * 86_400_000 + 3_600_000));
    adminA = await token(h.staff, 'audit-admin', { expiresIn: '72h' });
    const before = await status();
    expect(before.business_date).toBe(addDays(realToday, 1));
    expect(before.calendar_date).toBe(addDays(realToday, 2));
    expect(before.days_behind_calendar).toBe(1);
    expect(before.can_close).toBe(true);
    // The clock moving does not move the postings.
    const guest = await call<{ data: { reservation_id: string }[] }>(
      h,
      'GET',
      `${base()}/front-desk/in-house`,
      { token: adminA },
    );
    const target = guest.body.data[0]?.reservation_id as string;
    const f = await folioOf(target);
    const charge = await call(h, 'POST', `${base()}/folios/${f.id}/postings`, {
      token: adminA,
      body: { kind: 'charge', description: 'Late charge', amount: '10' },
    });
    expect(charge.status).toBe(201);
    const posted = (await folioOf(target)).postings.find((p) => p.amount === '10.0000');
    expect(posted?.business_date).toBe(addDays(realToday, 1));
    // Closing catches up one day at a time.
    const closed = await close({
      business_date: addDays(realToday, 1),
      mark_no_shows: true,
    });
    expect(closed.status).toBe(201);
    expect((await status()).business_date).toBe(addDays(realToday, 2));
    vi.useRealTimers();
  });
});

describe('Concurrency, permissions and isolation', () => {
  it('two people closing the same day at once: exactly one succeeds', async () => {
    const s = await status();
    const d = s.business_date;
    // Move the clock so that this date may be closed.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 5 * 86_400_000));
    adminA = await token(h.staff, 'audit-admin', { expiresIn: '72h' });
    const results = await Promise.all([
      close({ business_date: d, mark_no_shows: true }),
      close({ business_date: d, mark_no_shows: true }),
      close({ business_date: d, mark_no_shows: true }),
    ]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(2);
    const { rows } = await admin.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM app.fd_business_day WHERE property_id = $1 AND status = 'open'",
      [P],
    );
    expect(rows[0]?.n).toBe('1');
    vi.useRealTimers();
  });

  it('closing needs its own permission and fresh MFA; reading needs only the read permission', async () => {
    adminA = await token(h.staff, 'audit-admin');
    const invite = await call<{ user: { id: string }; invitation: { token: string } }>(
      h,
      'POST',
      `/v1/organizations/${orgA}/users`,
      { token: adminA, body: { display_name: 'Auditor', realm: 'hotel_employee' } },
    );
    const clerk = await token(h.staff, 'audit-clerk');
    await call(h, 'POST', `/v1/organizations/${orgA}/invitations/accept`, {
      token: clerk,
      body: { token: invite.body.invitation.token },
    });
    const role = await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/roles`, {
      token: adminA,
      body: {
        code: 'auditor_ro',
        name: 'Night auditor (read only)',
        permissions: ['frontdesk:night_audit:read', 'reservation:read', 'folio:read'],
      },
    });
    await call(h, 'POST', `/v1/organizations/${orgA}/role-assignments`, {
      token: adminA,
      body: { user_id: invite.body.user.id, role_id: role.body.id, scope_property_id: P },
    });
    expect(
      (await call(h, 'GET', `${base()}/front-desk/night-audit`, { token: clerk })).status,
    ).toBe(200);
    expect(
      (await call(h, 'GET', `${base()}/front-desk/night-audit/days`, { token: clerk })).status,
    ).toBe(200);
    const s = await status();
    expect((await close({ business_date: s.business_date }, clerk)).status).toBe(403);
    // A holder of the permission without fresh MFA is refused too.
    const noMfa = await token(h.staff, 'audit-admin', { mfa: false });
    expect((await close({ business_date: s.business_date }, noMfa)).status).toBe(403);
    // A person with no night-audit permission cannot even read it.
    const nobody = await token(h.staff, 'audit-nobody');
    expect(
      (await call(h, 'GET', `${base()}/front-desk/night-audit`, { token: nobody })).status,
    ).toBeGreaterThanOrEqual(403);
  });

  it('another organization cannot read or close this property', async () => {
    const { adminToken: other } = await provisionTenant(h, [uuidv7()], 'audit-admin-b');
    expect(
      (await call(h, 'GET', `${base()}/front-desk/night-audit`, { token: other })).status,
    ).toBe(404);
    const s = await status();
    expect((await close({ business_date: s.business_date }, other)).status).toBe(404);
  });
});
