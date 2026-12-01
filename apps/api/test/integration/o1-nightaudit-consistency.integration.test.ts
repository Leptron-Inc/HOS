import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/app-config.js';
import { uuidv7 } from '../../src/kernel/ids.js';
import { PlatformServices } from '../../src/platform/platform-services.js';
import { WorkerRuntime } from '../../src/platform/worker/worker-runtime.js';
import {
  call,
  provisionTenant,
  startHarness,
  token,
  type Harness,
} from '../support/http-harness.js';

/**
 * Financial consistency of the night audit (O1): the posting gate and the freeze. A financial write
 * (payment capture, refund, folio posting, check-in or check-out) either commits before the audit freezes
 * the day, and is in the snapshot, or is refused until the date has advanced, and lands on the new date.
 * The snapshot is computed under the freeze and the day is closed only if that freeze is still held.
 */
const urls = inject('hosDb');
let h: Harness; // API instance A
let h2: Harness; // API instance B (its own business-date cache)
let services: PlatformServices;
let admin: pg.Pool;
const Q = uuidv7();
let orgA: string;
let adminA: string;
let guestId: string;
let std: string;
let plan: string;
let roomIndex = 0;
const roomIds: string[] = [];
const t0 = Date.now();
const realToday = new Date(t0).toISOString().slice(0, 10);
const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const base = () => `/v1/organizations/${orgA}/properties/${Q}`;
const ifMatch = (v: number) => ({ 'if-match': `"${v}"` });

interface Res {
  id: string;
  version: number;
  status: string;
}
interface Folio {
  id: string;
  postings: { id: string; kind: string; business_date: string; amount: string }[];
  summary: { balance: string };
}
interface Status {
  business_date: string;
  audit_state: string;
  exceptions: { code: string; severity: string; count: number; records: { type: string }[] }[];
  reconciliation: { discrepancies: { code: string }[] };
}
interface Closed {
  code?: string;
  closed_date: string;
}
interface Snapshot {
  checksum_valid: boolean;
  postings_unchanged: boolean;
  figures: {
    payments: { currency: string; captured: string; refunded: string }[];
    exceptions_at_close: { code: string; count: number }[];
    reconciliation: {
      discrepancies: unknown[];
      currencies: { payments_posted: string; refunds_posted: string }[];
    };
  };
}

async function clock(days: number): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true, advanceTimeDelta: 5 });
  vi.setSystemTime(new Date(t0 + days * 86_400_000));
  adminA = await token(h.staff, 'cons-admin', { expiresIn: '72h' });
}
const status = async (server = h, tokenValue = adminA) =>
  (await call<Status>(server, 'GET', `${base()}/front-desk/night-audit`, { token: tokenValue }))
    .body;
const close = (body: Record<string, unknown>, server = h, key = uuidv7()) =>
  call<Closed>(server, 'POST', `${base()}/front-desk/night-audit/close`, {
    token: adminA,
    body,
    idempotencyKey: key,
  });
const snapshot = async (date: string) =>
  (
    await call<Snapshot>(h, 'GET', `${base()}/front-desk/night-audit/days/${date}/snapshot`, {
      token: adminA,
    })
  ).body;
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
async function stay(arrival: string, nights: number, checkIn: boolean): Promise<Res> {
  const r = await call<Res>(h, 'POST', `${base()}/reservations`, {
    token: adminA,
    body: {
      guest_id: guestId,
      room_type_id: std,
      rate_plan_id: plan,
      adults: 1,
      source: 'phone',
      arrival,
      departure: addDays(arrival, nights),
    },
  });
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
const folioOf = async (reservationId: string, server = h) =>
  (
    await call<Folio>(server, 'GET', `${base()}/reservations/${reservationId}/folio`, {
      token: adminA,
    })
  ).body;
const cash = (folioId: string, amount: string, server = h, key = uuidv7()) =>
  call<{ id: string; code?: string }>(server, 'POST', `${base()}/folios/${folioId}/payments`, {
    token: adminA,
    body: { method: 'cash', amount },
    idempotencyKey: key,
  });
const m5 = async (date: string) =>
  (
    await admin.query<{ n: string; total: string | null }>(
      "SELECT count(*)::text AS n, sum(amount)::text AS total FROM app.pay_payment WHERE property_id = $1 AND status = 'captured' AND business_date = $2",
      [Q, date],
    )
  ).rows[0];
const folioPayments = async (date: string) =>
  (
    await admin.query<{ total: string | null }>(
      "SELECT (-sum(amount))::text AS total FROM app.fol_posting WHERE property_id = $1 AND kind = 'payment' AND business_date = $2",
      [Q, date],
    )
  ).rows[0]?.total;
const frozen = async () =>
  (
    await admin.query<{ f: string | null }>(
      "SELECT freeze_run_id::text AS f FROM app.fd_business_day WHERE property_id = $1 AND status = 'open'",
      [Q],
    )
  ).rows[0]?.f ?? null;

/**
 * Holds the next audit just after it has frozen the day (before it looks again), so a test can act while
 * the day is frozen. `release(error)` lets it continue, or makes that step fail.
 */
function pauseUnderFreeze() {
  let release!: (error?: Error) => void;
  let entered!: () => void;
  const barrier = new Promise<void>((resolve, reject) => {
    release = (error) => (error === undefined ? resolve() : reject(error));
  });
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const audit = services.nightAudit as unknown as {
    progress: (runId: string, steps: unknown, frozenProperty?: string) => Promise<void>;
  };
  const real = audit.progress.bind(services.nightAudit);
  let paused = false;
  vi.spyOn(audit, 'progress').mockImplementation(async (runId, steps, frozenProperty) => {
    if (frozenProperty !== undefined && !paused) {
      paused = true;
      entered();
      await barrier;
    }
    return real(runId, steps, frozenProperty);
  });
  return { release, reached };
}

beforeAll(async () => {
  h = await startHarness(urls);
  h2 = await startHarness(urls, {}, h);
  services = h.app.get(PlatformServices);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(h, [Q], 'cons-admin'));
  std = (
    await call<{ id: string }>(h, 'POST', `${base()}/room-types`, {
      token: adminA,
      body: { code: 'STD', name: 'Standard', max_occupancy: 2 },
    })
  ).body.id;
  for (let i = 1; i <= 16; i += 1)
    roomIds.push(
      (
        await call<{ id: string }>(h, 'POST', `${base()}/rooms`, {
          token: adminA,
          body: { room_type_id: std, number: `7${i}` },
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
      to: addDays(realToday, 60),
      amount: '5000',
    },
  });
  guestId = (
    await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/guests`, {
      token: adminA,
      body: { given_name: 'Gate', family_name: 'Test' },
    })
  ).body.id;
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  vi.useRealTimers();
  await admin.end();
  await h2.close();
  await h.close();
});

let guest: Res; // in house for the whole file
let guestFolio: Folio;
let other: Res; // a second guest in house (for check-out attempts)

describe('Pending payments', () => {
  it('are listed as findings, are not in the day’s figures, and do not block the close', async () => {
    await clock(0);
    guest = await stay(realToday, 14, true);
    other = await stay(realToday, 14, true);
    guestFolio = await folioOf(guest.id);
    const provider = services.testPaymentProvider;
    if (provider === null) throw new Error('test provider missing');
    const start = await call<{ payment: { id: string }; client: { order_id: string } }>(
      h,
      'POST',
      `${base()}/folios/${guestFolio.id}/online-payments`,
      { token: adminA, body: { amount: '1500', provider: 'test' }, idempotencyKey: uuidv7() },
    );
    expect(start.status).toBe(201);
    const s = await status();
    const finding = s.exceptions.find((e) => e.code === 'pending_payments');
    expect(finding).toMatchObject({ severity: 'warning', count: 1 });
    expect(finding?.records[0]?.type).toBe('payment');
    expect(s.audit_state).toBe('ready'); // a warning, not a blocker
    const closed = await close({ business_date: realToday });
    expect(closed.status).toBe(201);
    const snap = await snapshot(realToday);
    expect(snap.figures.payments).toEqual([]); // nothing captured on that day
    expect(snap.figures.exceptions_at_close).toContainEqual({
      code: 'pending_payments',
      severity: 'warning',
      count: 1,
    });
    // It is captured later, on the day it is captured: the new business date, never the closed one.
    await clock(1);
    const proof = provider.simulateCheckout(start.body.client.order_id);
    const done = await call<{ status: string }>(
      h,
      'POST',
      `${base()}/payments/${start.body.payment.id}/complete`,
      { token: adminA, body: { proof } },
    );
    expect(done.body.status).toBe('captured');
    const row = await admin.query<{ business_date: string }>(
      'SELECT business_date::text FROM app.pay_payment WHERE id = $1',
      [start.body.payment.id],
    );
    expect(row.rows[0]?.business_date).toBe(addDays(realToday, 1));
  });
});

describe('Captures arriving while the day is being closed', () => {
  it('are refused while the day is frozen, reads still work, and the payment lands on the new date', async () => {
    await clock(1);
    await drain();
    const date = addDays(realToday, 1);
    // One payment before the audit: it is in the day's figures.
    expect((await cash(guestFolio.id, '1000')).status).toBe(201);
    await drain();
    const pause = pauseUnderFreeze();
    const audit = close({ business_date: date });
    await pause.reached; // the day is frozen, the audit is paused
    expect(await frozen()).not.toBeNull();
    // A capture, a refund-type write, a manual posting and a check-out are all refused...
    const during = await cash(guestFolio.id, '700');
    expect(during.status).toBe(409);
    expect(during.body.code).toBe('frontdesk.business_day_closing');
    const charge = await call<{ code?: string }>(
      h,
      'POST',
      `${base()}/folios/${guestFolio.id}/postings`,
      {
        token: adminA,
        body: { kind: 'charge', description: 'Late minibar', amount: '90' },
        idempotencyKey: uuidv7(),
      },
    );
    expect(charge.status).toBe(409);
    expect(charge.body.code).toBe('frontdesk.business_day_closing');
    const out = await call<{ code?: string }>(
      h,
      'POST',
      `${base()}/reservations/${other.id}/check-out`,
      {
        token: adminA,
        headers: ifMatch(other.version),
      },
    );
    expect(out.status).toBe(409);
    expect(out.body.code).toBe('frontdesk.business_day_closing');
    // ...but reading is not: the folio and the audit status are still served.
    expect((await folioOf(guest.id)).id).toBe(guestFolio.id);
    expect((await status()).audit_state).toBeDefined();
    // The audit finishes; the refused capture is retried and lands on the new business date.
    pause.release();
    expect((await audit).status).toBe(201);
    expect(await frozen()).toBeNull();
    const retried = await cash(guestFolio.id, '700');
    expect(retried.status).toBe(201);
    await drain();
    const next = addDays(date, 1);
    expect((await m5(next))?.total).toBe('700.0000');
    expect(await folioPayments(next)).toBe('700.0000');
    // The snapshot holds exactly what was committed before the freeze (the 1,500 online capture of the
    // morning and the 1,000 cash payment), and still matches the books.
    const snap = await snapshot(date);
    expect(snap.checksum_valid).toBe(true);
    expect(snap.postings_unchanged).toBe(true);
    expect(snap.figures.payments).toEqual([
      { currency: 'INR', captured: '2500.0000', refunded: '0.0000' },
    ]);
    expect((await m5(date))?.total).toBe('2500.0000');
    expect(await folioPayments(date)).toBe('2500.0000');
  });

  it('a failed audit lifts the freeze; what was posted meanwhile is in the snapshot of the retry', async () => {
    await clock(2);
    await drain();
    const date = addDays(realToday, 2);
    const pause = pauseUnderFreeze();
    const audit = close({ business_date: date });
    await pause.reached;
    expect((await cash(guestFolio.id, '300')).status).toBe(409); // frozen
    pause.release(new Error('simulated failure under the freeze'));
    expect((await audit).status).toBeGreaterThanOrEqual(500);
    expect(await frozen()).toBeNull(); // the failed run released the day
    expect((await status()).business_date).toBe(date); // and the date did not move
    // Posting resumes on the same business date.
    expect((await cash(guestFolio.id, '300')).status).toBe(201);
    await drain();
    vi.restoreAllMocks();
    const retried = await close({ business_date: date });
    expect(retried.status).toBe(201);
    const snap = await snapshot(date);
    expect(snap.figures.payments).toEqual([
      { currency: 'INR', captured: '1000.0000', refunded: '0.0000' },
    ]);
    expect(snap.postings_unchanged).toBe(true);
    expect((await m5(date))?.total).toBe('1000.0000');
    expect(await folioPayments(date)).toBe('1000.0000');
  });

  it('a freeze that lapses cannot be used to close the day: the audit fails and the date stays', async () => {
    await clock(3);
    await drain();
    const date = addDays(realToday, 3);
    const pause = pauseUnderFreeze();
    const audit = close({ business_date: date });
    await pause.reached;
    // The freeze runs out (database clock), so writes are admitted again.
    await admin.query(
      "UPDATE app.fd_business_day SET freeze_until = clock_timestamp() - interval '1 second' WHERE property_id = $1 AND status = 'open'",
      [Q],
    );
    expect((await cash(guestFolio.id, '125')).status).toBe(201); // lands on the still-open day
    pause.release();
    const result = await audit;
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('frontdesk.freeze_lost');
    expect((await status()).business_date).toBe(date);
    vi.restoreAllMocks();
    await drain();
    expect((await close({ business_date: date })).status).toBe(201);
    const snap = await snapshot(date);
    expect(snap.figures.payments[0]?.captured).toBe('125.0000'); // the late capture is in the figures
    expect(snap.postings_unchanged).toBe(true);
  });
});

describe('Payment and refund mismatches', () => {
  it('a refund that the folios do not show yet blocks the close, with no way to override it', async () => {
    await clock(4);
    await drain();
    const date = addDays(realToday, 4);
    const paid = await cash(guestFolio.id, '400');
    expect(paid.status).toBe(201);
    await drain();
    const refund = await call(h, 'POST', `${base()}/payments/${paid.body.id}/refunds`, {
      token: adminA,
      body: { amount: '150', reason: 'Guest overpaid' },
    });
    expect(refund.status).toBe(201);
    const s = await status();
    expect(s.reconciliation.discrepancies.map((d) => d.code)).toEqual(['refund_postings_mismatch']);
    const refused = await close({
      business_date: date,
      overrides: [{ code: 'refund_postings_mismatch', reason: 'close it anyway please' }],
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('frontdesk.refund_postings_mismatch');
    expect(await frozen()).toBeNull(); // a refused close leaves nothing frozen
    expect((await cash(guestFolio.id, '10')).status).toBe(201); // posting still works
    await drain();
    expect((await close({ business_date: date })).status).toBe(201);
    const snap = await snapshot(date);
    expect(snap.figures.reconciliation.discrepancies).toEqual([]);
    expect(snap.figures.payments).toEqual([
      { currency: 'INR', captured: '410.0000', refunded: '150.0000' },
    ]);
  });
});

describe('Two API instances with separate business-date caches', () => {
  it('an instance whose cache is stale can neither post to the closed date nor use it', async () => {
    await clock(5);
    await drain();
    const date = addDays(realToday, 5);
    // Instance B learns the open date (its cache now says `date` for a few seconds)...
    expect((await call(h2, 'GET', `${base()}/front-desk/arrivals`, { token: adminA })).status).toBe(
      200,
    );
    // ...instance A closes it...
    expect((await close({ business_date: date }, h)).status).toBe(201);
    const next = addDays(date, 1);
    // ...and B, still holding the old date, is asked to post. The database decides, not the cache.
    const clerk = await userWith('cons-clerk', 'cons_clerk', [
      'folio:read',
      'folio:posting:manual',
      'payment:offline:record',
      'reservation:read',
    ]);
    const viaB = await call<{ business_date: string; code?: string }>(
      h2,
      'POST',
      `${base()}/folios/${guestFolio.id}/postings`,
      {
        token: adminA,
        body: { kind: 'charge', description: 'Spa', amount: '800' },
        idempotencyKey: uuidv7(),
      },
    );
    expect(viaB.status).toBe(201);
    expect(viaB.body.business_date).toBe(next);
    // Asking for the closed date by name goes through the closed-date rule, whatever the cache says.
    const stale = await call<{ code?: string }>(
      h2,
      'POST',
      `${base()}/folios/${guestFolio.id}/postings`,
      {
        token: clerk,
        body: {
          kind: 'charge',
          description: 'Spa',
          amount: '800',
          business_date: date,
          reason: 'x y z',
        },
        idempotencyKey: uuidv7(),
      },
    );
    expect(stale.status).toBe(403); // no folio:posting:backdate
    // A payment captured through B is stamped with the authoritative date.
    const pay = await cash(guestFolio.id, '200', h2);
    expect(pay.status).toBe(201);
    const row = await admin.query<{ business_date: string }>(
      'SELECT business_date::text FROM app.pay_payment WHERE id = $1',
      [pay.body.id],
    );
    expect(row.rows[0]?.business_date).toBe(next);
    // The room night for the new date is charged by whichever instance reads the folio first, once.
    await folioOf(guest.id, h2);
    await folioOf(guest.id, h);
    const f = await folioOf(guest.id);
    expect(
      f.postings.filter((p) => p.kind === 'room_charge' && p.business_date === next),
    ).toHaveLength(1);
  });

  it('both instances racing to close the same day: one closes it, the other is refused', async () => {
    await clock(6);
    await drain();
    const date = addDays(realToday, 6);
    const results = await Promise.all([
      close({ business_date: date }, h),
      close({ business_date: date }, h2),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((await status(h2)).business_date).toBe(addDays(date, 1));
  });
});

describe('Concurrent payments and closure', () => {
  it('every capture lands on exactly one business date, and the snapshot equals the books', async () => {
    await clock(7);
    await drain();
    const date = addDays(realToday, 7);
    const amounts = Array.from({ length: 10 }, (_, i) => String(100 + i));
    // Payments race with the close. Each ends as captured (201) or refused while the day is frozen
    // (409) and is then retried; the close itself may be refused while a capture is not yet on the
    // folio (the worker runs between the attempts).
    const raced = await Promise.all([
      ...amounts.map((a) => cash(guestFolio.id, a)),
      close({ business_date: date }),
    ]);
    const outcome = raced.slice(0, amounts.length);
    for (const r of outcome) expect([201, 409]).toContain(r.status);
    for (const r of outcome.filter((x) => x.status === 409))
      expect(r.body.code).toBe('frontdesk.business_day_closing');
    let closed = raced[amounts.length]?.status === 201;
    for (let attempt = 0; !closed && attempt < 6; attempt += 1) {
      await drain();
      closed = (await close({ business_date: date })).status === 201;
    }
    expect(closed).toBe(true);
    // The refused payments are retried: they land on the new date.
    const refused = outcome.flatMap((r, i) => (r.status === 409 ? [amounts[i] ?? '0'] : []));
    for (const a of refused) expect((await cash(guestFolio.id, a)).status).toBe(201);
    await drain();
    const next = addDays(date, 1);
    const sum = (list: string[]) => list.reduce((n, a) => n + Number(a), 0);
    const kept = amounts.filter((_, i) => outcome[i]?.status === 201);
    // Nothing is lost or counted twice: the two dates together hold every payment exactly once.
    const onDate = Number((await m5(date))?.total ?? 0);
    const onNext = Number((await m5(next))?.total ?? 0);
    expect(onDate + onNext).toBe(sum(amounts));
    expect(onDate).toBeGreaterThanOrEqual(sum(kept));
    // The folios agree with M5 date by date, and the snapshot is what the books say.
    expect(Number((await folioPayments(date)) ?? 0)).toBe(onDate);
    expect(Number((await folioPayments(next)) ?? 0)).toBe(onNext);
    const snap = await snapshot(date);
    expect(snap.checksum_valid).toBe(true);
    expect(snap.postings_unchanged).toBe(true);
    expect(snap.figures.reconciliation.discrepancies).toEqual([]);
    expect(Number(snap.figures.payments[0]?.captured ?? 0)).toBe(onDate);
    expect(Number(snap.figures.reconciliation.currencies[0]?.payments_posted ?? 0)).toBe(onDate);
  });
});

async function userWith(subject: string, code: string, permissions: string[]): Promise<string> {
  const invite = await call<{ user: { id: string }; invitation: { token: string } }>(
    h,
    'POST',
    `/v1/organizations/${orgA}/users`,
    { token: adminA, body: { display_name: subject, realm: 'hotel_employee' } },
  );
  const tokenValue = await token(h.staff, subject, { expiresIn: '72h' });
  await call(h, 'POST', `/v1/organizations/${orgA}/invitations/accept`, {
    token: tokenValue,
    body: { token: invite.body.invitation.token },
  });
  const role = await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/roles`, {
    token: adminA,
    body: { code, name: code, permissions },
  });
  await call(h, 'POST', `/v1/organizations/${orgA}/role-assignments`, {
    token: adminA,
    body: { user_id: invite.body.user.id, role_id: role.body.id, scope_property_id: Q },
  });
  return tokenValue;
}
