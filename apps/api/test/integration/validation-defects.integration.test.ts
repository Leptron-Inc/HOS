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
 * Regression tests for the three defects found by product validation (2026-12-01), each with the
 * founder's decision:
 *  - D-1: folio postings and check-out are dated in the property's time zone, not the server's UTC
 *    date (tested across the Asia/Kolkata midnight boundary, UTC+05:30);
 *  - D-3: a payment may not exceed what is owed, also under concurrency and before the folio sees the
 *    payment (payments reach the folio asynchronously); a closed folio never goes negative;
 *  - D-2: a reservation for a past arrival needs a reason and the back-dating permission, and is audited.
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
const realUtcDate = new Date().toISOString().slice(0, 10);
const day = (offset: number) =>
  new Date(Date.parse(`${realUtcDate}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);

interface Folio {
  id: string;
  version: number;
  status: string;
  postings: { id: string; kind: string; amount: string; business_date: string }[];
  summary: { charges: string; allowances: string; payments: string; balance: string };
}
interface Res {
  id: string;
  version: number;
  status: string;
  code?: string;
}

const ifMatch = (v: number) => ({ 'if-match': `"${v}"` });
const folioOf = async (reservationId: string) =>
  (await call<Folio>(h, 'GET', `${base()}/reservations/${reservationId}/folio`, { token: adminA }))
    .body;
const pay = (folioId: string, amount: string, key = uuidv7(), method = 'cash') =>
  call<{ id: string; status: string; code?: string }>(
    h,
    'POST',
    `${base()}/folios/${folioId}/payments`,
    { token: adminA, body: { method, amount }, idempotencyKey: key },
  );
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
const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** The property's current calendar date, from the API (it depends on the time zone and the clock). */
const propertyToday = async (): Promise<string> =>
  (await call<{ date: string }>(h, 'GET', `${base()}/front-desk`, { token: adminA })).body.date;
/**
 * A reservation arriving `arrivalOffset` days from the property's date, assigned and (when it is not
 * in the future) checked in. A past arrival is entered with a reason, as the rule requires.
 */
async function inHouse(arrivalOffset: number, nights: number, token = adminA): Promise<Res> {
  const today = await propertyToday();
  const r = await call<Res>(h, 'POST', `${base()}/reservations`, {
    token,
    body: {
      guest_id: guestId,
      room_type_id: std,
      rate_plan_id: plan,
      arrival: addDays(today, arrivalOffset),
      departure: addDays(today, arrivalOffset + nights),
      adults: 1,
      source: 'phone',
      ...(arrivalOffset < 0 ? { backdated_reason: 'Test: entered after arrival' } : {}),
    },
  });
  expect(r.body.status).toBe('confirmed');
  const assigned = await call<Res>(
    h,
    'POST',
    `${base()}/reservations/${r.body.id}/room-assignment`,
    {
      token,
      body: { room_id: roomIds[roomIndex++] },
      headers: ifMatch(r.body.version),
    },
  );
  expect(assigned.status).toBe(200);
  const ci = await call<Res>(h, 'POST', `${base()}/reservations/${r.body.id}/check-in`, {
    token,
    headers: ifMatch(assigned.body.version),
  });
  expect(ci.status).toBe(200);
  return ci.body;
}
beforeAll(async () => {
  h = await startHarness(urls);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(h, [P], 'defects-admin'));
  // The property runs on Asia/Kolkata (UTC+05:30).
  const tz = await call(h, 'PUT', `${base()}/configuration/localization.time_zone`, {
    token: adminA,
    body: {
      value: 'Asia/Kolkata',
      reason: 'Regression tests',
      effective_from: '2020-01-01T00:00:00.000Z', // in force at every instant the tests use
    },
  });
  expect(tz.status).toBe(200);
  std = (
    await call<{ id: string }>(h, 'POST', `${base()}/room-types`, {
      token: adminA,
      body: { code: 'STD', name: 'Standard', max_occupancy: 2 },
    })
  ).body.id;
  for (let i = 1; i <= 24; i += 1)
    roomIds.push(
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
    body: { rate_plan_id: plan, room_type_id: std, from: day(-5), to: day(20), amount: '5000' },
  });
  guestId = (
    await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/guests`, {
      token: adminA,
      body: { given_name: 'Defect', family_name: 'Guest' },
    })
  ).body.id;
});
afterAll(async () => {
  vi.useRealTimers();
  await admin.end();
  await h.close();
});

describe('D-3 overpayment is rejected (backend rule)', () => {
  it('a payment above the amount owed is refused; the exact balance is accepted; nothing more fits, even before the folio shows the payment', async () => {
    const stay = await inHouse(0, 1);
    const f = await folioOf(stay.id);
    expect(f.summary.balance).toBe('5000.0000');
    const over = await pay(f.id, '5000.01');
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('payment.exceeds_balance');
    expect((await pay(f.id, '5000')).status).toBe(201);
    // The folio has not posted the payment yet (it arrives through the worker), but M5 knows it.
    expect((await folioOf(stay.id)).summary.balance).toBe('5000.0000');
    const more = await pay(f.id, '1');
    expect(more.status).toBe(409);
    expect(more.body.code).toBe('payment.exceeds_balance');
    await drain();
    expect((await folioOf(stay.id)).summary.balance).toBe('0.0000');
    expect((await pay(f.id, '1')).status).toBe(409);
  });

  it('concurrent payments take turns: 5 requests of 2,000 against 5,000 owed capture exactly two', async () => {
    const stay = await inHouse(0, 1);
    const f = await folioOf(stay.id);
    const results = await Promise.all(Array.from({ length: 5 }, () => pay(f.id, '2000')));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(results.filter((r) => r.status === 409).map((r) => r.body.code)).toEqual([
      'payment.exceeds_balance',
      'payment.exceeds_balance',
      'payment.exceeds_balance',
    ]);
    const { rows } = await admin.query<{ total: string }>(
      "SELECT COALESCE(SUM(amount), 0)::text AS total FROM app.pay_payment WHERE folio_id = $1 AND status = 'captured'",
      [f.id],
    );
    expect(Number(rows[0]?.total)).toBe(4000);
    expect((await pay(f.id, '1000')).status).toBe(201); // the remainder fits
    expect((await pay(f.id, '0.01')).status).toBe(409);
    await drain();
    expect((await folioOf(stay.id)).summary.balance).toBe('0.0000');
  });

  it('a retry with the same Idempotency-Key returns the same payment and is not counted twice', async () => {
    const stay = await inHouse(0, 1);
    const f = await folioOf(stay.id);
    const key = uuidv7();
    const first = await pay(f.id, '5000', key);
    const replay = await pay(f.id, '5000', key);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    const { rows } = await admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM app.pay_payment WHERE folio_id = $1',
      [f.id],
    );
    expect(rows[0]?.n).toBe('1');
  });

  it('a refund frees room for a new payment, up to the refunded amount and no more', async () => {
    const stay = await inHouse(0, 1);
    const f = await folioOf(stay.id);
    const p = await pay(f.id, '5000');
    const refund = await call<{ status: string }>(
      h,
      'POST',
      `${base()}/payments/${p.body.id}/refunds`,
      {
        token: adminA,
        body: { amount: '2000', reason: 'Guest overpaid by mistake' },
      },
    );
    expect(refund.status).toBe(201);
    expect((await pay(f.id, '2000.01')).status).toBe(409);
    expect((await pay(f.id, '2000')).status).toBe(201);
  });

  it('an online payment that is still pending counts against the balance, and a closed folio never goes negative', async () => {
    const stay = await inHouse(0, 1);
    const f = await folioOf(stay.id);
    const start = await call<{ payment: { id: string }; code?: string }>(
      h,
      'POST',
      `${base()}/folios/${f.id}/online-payments`,
      { token: adminA, body: { amount: '5000', provider: 'test' } },
    );
    expect(start.status).toBe(201);
    const blocked = await call<{ code?: string }>(
      h,
      'POST',
      `${base()}/folios/${f.id}/online-payments`,
      {
        token: adminA,
        body: { amount: '1', provider: 'test' },
      },
    );
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('payment.exceeds_balance');
    expect((await pay(f.id, '1')).status).toBe(409);
  });

  it('after the folio is paid and closed, further payments are refused and the balance stays 0', async () => {
    const stay = await inHouse(0, 1);
    const f = await folioOf(stay.id);
    expect((await pay(f.id, '5000')).status).toBe(201);
    await drain();
    const closed = await call<Folio>(h, 'POST', `${base()}/folios/${f.id}/close`, {
      token: adminA,
      headers: ifMatch((await folioOf(stay.id)).version),
    });
    expect(closed.status).toBe(200);
    const late = await pay(f.id, '100');
    expect(late.status).toBe(409);
    await drain();
    const after = await folioOf(stay.id);
    expect(after.status).toBe('closed');
    expect(after.summary.balance).toBe('0.0000');
  });
});

describe('D-2 a past-dated reservation needs a reason and the back-dating permission', () => {
  const book = (body: Record<string, unknown>, tokenValue = adminA, key = uuidv7()) =>
    call<Res & { arrival: string }>(h, 'POST', `${base()}/reservations`, {
      token: tokenValue,
      idempotencyKey: key,
      body: {
        guest_id: guestId,
        room_type_id: std,
        rate_plan_id: plan,
        adults: 1,
        source: 'phone',
        ...body,
      },
    });

  it('without a reason it is refused', async () => {
    const r = await book({ arrival: day(-2), departure: day(-1) });
    expect(r.status).toBe(400);
  });

  it('with a reason, an authorized user creates it, and the audit trail records who, why, the dates and when', async () => {
    const reason = 'Test: guest stayed before the booking was entered';
    const key = uuidv7();
    const r = await book(
      { arrival: day(-2), departure: day(-1), backdated_reason: reason },
      adminA,
      key,
    );
    expect(r.status).toBe(201);
    expect(r.body.status).toBe('confirmed');
    const replay = await book(
      { arrival: day(-2), departure: day(-1), backdated_reason: reason },
      adminA,
      key,
    );
    expect(replay.body.id).toBe(r.body.id);
    const { rows } = await admin.query<{
      actor_id: string;
      recorded_at: Date;
      payload: Record<string, { after: unknown }>;
    }>(
      "SELECT actor_id, recorded_at, payload FROM audit.audit_record WHERE entity_id = $1 AND action = 'reservation.backdated_created'",
      [r.body.id],
    );
    expect(rows).toHaveLength(1); // the replay did not add a second record
    const row = rows[0];
    expect(row?.actor_id).toBeTruthy();
    expect(row?.recorded_at).toBeInstanceOf(Date);
    expect(row?.payload.reason?.after).toBe(reason);
    expect(row?.payload.arrival?.after).toBe(day(-2));
    expect(row?.payload.departure?.after).toBe(day(-1));
    expect(row?.payload.property_date?.after).toBeTruthy();
  });

  it('a reason on a current or future arrival is refused (it would misdescribe the audit trail)', async () => {
    const r = await book({
      arrival: day(3),
      departure: day(4),
      backdated_reason: 'Not needed here',
    });
    expect(r.status).toBe(400);
  });

  it('a user with reservation:create but not reservation:create_backdated is rejected, with or without a reason', async () => {
    const invite = await call<{ user: { id: string }; invitation: { token: string } }>(
      h,
      'POST',
      `/v1/organizations/${orgA}/users`,
      { token: adminA, body: { display_name: 'Desk Clerk', realm: 'hotel_employee' } },
    );
    expect(invite.status).toBe(201);
    const clerk = await token(h.staff, 'defects-clerk');
    expect(
      (
        await call(h, 'POST', `/v1/organizations/${orgA}/invitations/accept`, {
          token: clerk,
          body: { token: invite.body.invitation.token },
        })
      ).status,
    ).toBe(201);
    const role = await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/roles`, {
      token: adminA,
      body: {
        code: 'desk_clerk',
        name: 'Desk clerk',
        permissions: ['reservation:read', 'reservation:create', 'inventory:availability:read'],
      },
    });
    expect(role.status).toBe(201);
    expect(
      (
        await call(h, 'POST', `/v1/organizations/${orgA}/role-assignments`, {
          token: adminA,
          body: { user_id: invite.body.user.id, role_id: role.body.id, scope_property_id: P },
        })
      ).status,
    ).toBe(201);
    // The clerk can book a current stay...
    expect((await book({ arrival: day(5), departure: day(6) }, clerk)).status).toBe(201);
    // ...but not a past one, whatever the reason.
    const withReason = await book(
      { arrival: day(-2), departure: day(-1), backdated_reason: 'I need it' },
      clerk,
    );
    expect(withReason.status).toBe(403);
    const without = await book({ arrival: day(-2), departure: day(-1) }, clerk);
    expect([400, 403]).toContain(without.status);
    const { rows } = await admin.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM audit.audit_record WHERE action = 'reservation.backdated_created' AND actor_id = (SELECT id FROM app.iam_user WHERE display_name = 'Desk Clerk' LIMIT 1)",
    );
    expect(rows[0]?.n).toBe('0');
  });

  it('editing a reservation cannot move its arrival into the past (that needs the controlled creation path)', async () => {
    const r = await book({ arrival: day(6), departure: day(8) });
    const edit = await call<{ code?: string }>(h, 'PATCH', `${base()}/reservations/${r.body.id}`, {
      token: adminA,
      body: { arrival: day(-1) },
      headers: ifMatch(r.body.version),
    });
    expect(edit.status).toBe(409);
    expect(edit.body.code).toBe('reservation.arrival_in_past');
  });
});

describe('D-1 postings and dates follow the property time zone (Asia/Kolkata)', () => {
  // From 18:30 UTC to midnight UTC it is already the next day in Kolkata (UTC+05:30): the server's UTC
  // date and the property's date differ. The faked instant is never earlier than the real clock (the
  // database and the 15-minute inventory holds run on real time), so it is the real time plus two
  // minutes when that is already in the window, else 18:31 UTC today. (A run in the last two minutes
  // before UTC midnight would cross the date and is not supported.)
  let fakedAt = 0;
  const lateEvening = () => new Date(fakedAt);

  beforeAll(() => {
    fakedAt = Math.max(Date.parse(`${realUtcDate}T18:31:00Z`), Date.now() + 120_000);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(lateEvening());
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  it('the property date flips exactly at local midnight (18:30 UTC), not at UTC midnight', async () => {
    const dateAt = async (iso: string) => {
      vi.setSystemTime(new Date(iso));
      const t = await token(h.staff, 'defects-admin', { expiresIn: '72h' });
      return (await call<{ date: string }>(h, 'GET', `${base()}/front-desk`, { token: t })).body
        .date;
    };
    expect(await dateAt(`${realUtcDate}T18:29:59Z`)).toBe(realUtcDate);
    expect(await dateAt(`${realUtcDate}T18:30:00Z`)).toBe(day(1));
    expect(await dateAt(`${realUtcDate}T23:59:59Z`)).toBe(day(1));
    expect(await dateAt(`${day(1)}T00:00:01Z`)).toBe(day(1)); // UTC has turned over; still the same local day
    vi.setSystemTime(lateEvening());
  });

  it('manual charge, allowance, reversal and payment postings carry the property date, and reports agree', async () => {
    adminA = await token(h.staff, 'defects-admin', { expiresIn: '72h' });
    // At 01:30 IST the property's date is day(1) while the server's UTC date is still day(0).
    expect(await propertyToday()).toBe(day(1));
    // Earlier tests left stays in this property, so the dashboard and reports are compared as changes
    // from a baseline taken before this stay.
    type Dash = {
      business_date: string;
      sections: {
        revenue: { room_revenue: string; total_revenue: string };
        payments: { captured: string };
      };
    };
    type Rev = { rows: { date: string; total_revenue: string }[] };
    const dashNow = async () =>
      (await call<Dash>(h, 'GET', `${base()}/dashboards/property`, { token: adminA })).body;
    const revNow = async () =>
      Object.fromEntries(
        (
          await call<Rev>(h, 'GET', `${base()}/reports/revenue?from=${day(0)}&to=${day(1)}`, {
            token: adminA,
          })
        ).body.rows.map((r) => [r.date, Number(r.total_revenue)]),
      );
    const payNow = async () =>
      Number(
        (
          await call<{ totals: { captured: string } }>(
            h,
            'GET',
            `${base()}/reports/payments?from=${day(0)}&to=${day(1)}`,
            { token: adminA },
          )
        ).body.totals.captured,
      );
    await drain();
    const before = { dash: await dashNow(), rev: await revNow(), pay: await payNow() };
    const stay = await inHouse(0, 2);
    const f = await folioOf(stay.id);
    const dated = (rows: Folio['postings']) => rows.map((p) => [p.kind, p.business_date]);
    expect(f.postings).toHaveLength(1);
    expect(dated(f.postings)).toEqual([['room_charge', day(1)]]);

    const charge = await call<{ id: string }>(h, 'POST', `${base()}/folios/${f.id}/postings`, {
      token: adminA,
      body: { kind: 'charge', description: 'Minibar', amount: '300' },
    });
    expect(charge.status).toBe(201);
    const allowance = await call(h, 'POST', `${base()}/folios/${f.id}/postings`, {
      token: adminA,
      body: { kind: 'allowance', description: 'Goodwill', amount: '100', reason: 'Late room' },
    });
    expect(allowance.status).toBe(201);
    const extra = await call<{ id: string }>(h, 'POST', `${base()}/folios/${f.id}/postings`, {
      token: adminA,
      body: { kind: 'charge', description: 'Laundry', amount: '50' },
    });
    const reversal = await call(
      h,
      'POST',
      `${base()}/folios/${f.id}/postings/${extra.body.id}/reverse`,
      {
        token: adminA,
        body: { reason: 'Disputed' },
        headers: ifMatch((await folioOf(stay.id)).version),
      },
    );
    expect(reversal.status).toBe(201);
    expect((await pay(f.id, '1000')).status).toBe(201);
    await drain();

    const after = await folioOf(stay.id);
    // Every posting, including those made at 01:30 IST when UTC still shows the previous day, is on day(1).
    for (const p of after.postings) expect([p.kind, p.business_date]).toEqual([p.kind, day(1)]);
    expect(after.postings.map((p) => p.kind).sort()).toEqual(
      ['allowance', 'charge', 'charge', 'payment', 'reversal', 'room_charge'].sort(),
    );
    // Balance: 5000 + 300 - 100 + 50 - 50 - 1000 = 4200.
    expect(after.summary.balance).toBe('4200.0000');

    // Dashboard and reports use the same date and the same amounts: room 5000; total revenue =
    // 5000 + 300 (charge) - 100 (allowance) + 0 (laundry and its reversal) = 5200; payments 1000.
    const dash = await dashNow();
    expect(dash.business_date).toBe(day(1));
    expect(
      Number(dash.sections.revenue.room_revenue) -
        Number(before.dash.sections.revenue.room_revenue),
    ).toBe(5000);
    expect(
      Number(dash.sections.revenue.total_revenue) -
        Number(before.dash.sections.revenue.total_revenue),
    ).toBe(5200);
    expect(
      Number(dash.sections.payments.captured) - Number(before.dash.sections.payments.captured),
    ).toBe(1000);
    const rev = await revNow();
    expect((rev[day(1)] ?? 0) - (before.rev[day(1)] ?? 0)).toBe(5200);
    expect((rev[day(0)] ?? 0) - (before.rev[day(0)] ?? 0)).toBe(0); // nothing leaks onto the UTC date
    expect((await payNow()) - before.pay).toBe(1000);
    // The database holds the same dates.
    const { rows } = await admin.query<{ business_date: string }>(
      'SELECT DISTINCT business_date::text AS business_date FROM app.fol_posting WHERE folio_id = $1',
      [f.id],
    );
    expect(rows.map((r) => r.business_date)).toEqual([day(1)]);
  });

  it('check-out is dated in the property time zone: an early check-out charges only the nights up to that local date', async () => {
    // Stay day(0) to day(4), entered as back-dated (the property date is day(1)); checked in, then out at 01:30 IST.
    const stay = await inHouse(-1, 4);
    // Due nights so far: day(0) and day(1) (night day(1) has begun in Kolkata).
    expect((await folioOf(stay.id)).postings.map((p) => p.business_date).sort()).toEqual([
      day(0),
      day(1),
    ]);
    const out = await call<Res>(h, 'POST', `${base()}/front-desk/stays/${stay.id}/check-out`, {
      token: adminA,
      body: { balance_exception_reason: 'Paid by company later' },
      headers: ifMatch(stay.version),
    });
    expect(out.status).toBe(200);
    await drain();
    const after = await folioOf(stay.id);
    // No night from the check-out date on is charged afterwards.
    expect(
      after.postings
        .filter((p) => p.kind === 'room_charge')
        .map((p) => p.business_date)
        .sort(),
    ).toEqual([day(0), day(1)]);
  });
});
