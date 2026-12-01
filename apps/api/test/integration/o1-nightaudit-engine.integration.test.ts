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
 * The night audit engine (O1; TQ-04 option B): pre-audit findings, reconciliation, overrides, durable
 * runs, failure and retry, interrupted-run recovery, the immutable snapshot, closed-date posting rules,
 * and business dates in different time zones. Property P runs on UTC; PK on Asia/Kolkata (+05:30) and PH
 * on Pacific/Honolulu (-10:00).
 */
const urls = inject('hosDb');
let h: Harness;
let services: PlatformServices;
let admin: pg.Pool;
const P = uuidv7();
const PK = uuidv7();
const PH = uuidv7();
const PU = uuidv7(); // UTC, never closed in the time zone tests
let orgA: string;
let adminA: string;
let guestId: string;
let std: string;
let plan: string;
let roomIndex = 0;
const roomIds: string[] = [];
const t0 = Date.now();
const realToday = new Date(t0).toISOString().slice(0, 10); // property P runs on UTC
const addDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const base = (property = P) => `/v1/organizations/${orgA}/properties/${property}`;
const ifMatch = (v: number) => ({ 'if-match': `"${v}"` });

interface Res {
  id: string;
  version: number;
  status: string;
}
interface Posting {
  id: string;
  description: string;
  kind: string;
  business_date: string;
  amount: string;
}
interface Folio {
  id: string;
  version: number;
  postings: Posting[];
  summary: { balance: string };
}
interface Exc {
  code: string;
  severity: string;
  count: number;
  resolution: string;
  resolved_by: string;
  overridable: boolean;
  records: { type: string; id: string; label: string }[];
}
interface Recon {
  basis: string;
  currencies: Record<string, string>[];
  discrepancies: { code: string; expected: string; actual: string }[];
  outstanding_balances: { currency: string; amount: string }[];
  payments_received: { currency: string; captured: string; refunded: string }[];
  taxes: { status: string };
  outlet_revenue: { status: string };
}
interface Status {
  business_date: string;
  calendar_date: string;
  time_zone: string;
  mode: string;
  can_close: boolean;
  audit_state: string;
  blockers: string[];
  exceptions: Exc[];
  reconciliation: Recon;
  last_run: { status: string; attempt: number } | null;
}
interface Closed {
  code?: string;
  run_id: string;
  closed_date: string;
  next_business_date: string;
  no_shows_marked: number;
  snapshot_checksum: string;
  next_night_charges?: string;
  summary: Record<string, unknown> & { reconciliation: Recon };
}
interface Run {
  id: string;
  business_date: string;
  attempt: number;
  status: string;
  error_code: string | null;
  error_detail: string | null;
  overrides: { code: string; reason: string }[];
  steps: Record<string, { nights_posted?: number; marked_in_total?: number }>;
}
interface Snapshot {
  checksum: string;
  checksum_valid: boolean;
  postings_unchanged: boolean;
  figures: Record<string, unknown> & { reconciliation: Recon };
}

/** Moves the clock to `days` after the start of the run (only Date is faked) and renews the admin token. */
async function clock(days: number): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true, advanceTimeDelta: 5 });
  vi.setSystemTime(new Date(t0 + days * 86_400_000));
  adminA = await token(h.staff, 'engine-admin', { expiresIn: '72h' });
}
const status = async (property = P, tokenValue = adminA) =>
  (await call<Status>(h, 'GET', `${base(property)}/front-desk/night-audit`, { token: tokenValue }))
    .body;
const close = (body: Record<string, unknown>, tokenValue = adminA, key = uuidv7(), property = P) =>
  call<Closed>(h, 'POST', `${base(property)}/front-desk/night-audit/close`, {
    token: tokenValue,
    body,
    idempotencyKey: key,
  });
const runs = async (tokenValue = adminA, property = P) =>
  (
    await call<{ data: Run[] }>(h, 'GET', `${base(property)}/front-desk/night-audit/runs`, {
      token: tokenValue,
    })
  ).body.data;
const snapshot = (date: string, tokenValue = adminA, property = P) =>
  call<Snapshot>(h, 'GET', `${base(property)}/front-desk/night-audit/days/${date}/snapshot`, {
    token: tokenValue,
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
const folioOf = async (reservationId: string) =>
  (await call<Folio>(h, 'GET', `${base()}/reservations/${reservationId}/folio`, { token: adminA }))
    .body;
const postOn = (
  folioId: string,
  body: Record<string, unknown>,
  tokenValue = adminA,
  key = uuidv7(),
) =>
  call<Posting & { code?: string }>(h, 'POST', `${base()}/folios/${folioId}/postings`, {
    token: tokenValue,
    body,
    idempotencyKey: key,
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
    body: { user_id: invite.body.user.id, role_id: role.body.id, scope_property_id: P },
  });
  return tokenValue;
}
/** A direct database change as an operator would make it: the history triggers need the audit context. */
async function asOperator(sql: string, args: unknown[]): Promise<void> {
  const client = await admin.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      "SELECT set_config('hos.correlation_id', $1, true), set_config('hos.actor_id', $2, true), set_config('hos.organization_id', $3, true), set_config('hos.property_scope', 'all', true), set_config('hos.property_ids', '{}', true), set_config('hos.actor_realm', 'hotel_employee', true)",
      [uuidv7(), uuidv7(), orgA],
    );
    await client.query(sql, args);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
const count = async (sql: string, args: unknown[]): Promise<number> =>
  Number((await admin.query<{ n: string }>(sql, args)).rows[0]?.n);

beforeAll(async () => {
  h = await startHarness(urls);
  services = h.app.get(PlatformServices);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(
    h,
    [P, PK, PH, PU],
    'engine-admin',
  ));
  for (const [property, zone] of [
    [PK, 'Asia/Kolkata'],
    [PH, 'Pacific/Honolulu'],
  ] as const) {
    const tz = await call(h, 'PUT', `${base(property)}/configuration/localization.time_zone`, {
      token: adminA,
      body: {
        value: zone,
        reason: 'Night audit tests',
        effective_from: '2020-01-01T00:00:00.000Z',
      },
    });
    expect(tz.status).toBe(200);
  }
  std = (
    await call<{ id: string }>(h, 'POST', `${base()}/room-types`, {
      token: adminA,
      body: { code: 'STD', name: 'Standard', max_occupancy: 2 },
    })
  ).body.id;
  for (let i = 1; i <= 20; i += 1)
    roomIds.push(
      (
        await call<{ id: string }>(h, 'POST', `${base()}/rooms`, {
          token: adminA,
          body: { room_type_id: std, number: `5${i}` },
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
      to: addDays(realToday, 40),
      amount: '5000',
    },
  });
  guestId = (
    await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/guests`, {
      token: adminA,
      body: { given_name: 'Engine', family_name: 'Audit' },
    })
  ).body.id;
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  vi.useRealTimers();
  await admin.end();
  await h.close();
});

// Stays shared by the scenarios of property P.
let s1: Res; // in house three nights from day 0
let s2: Res; // confirmed arrival on day 0 that never comes
let s3: Res; // in house for one night from day 0
let runnerToken: string;
let s4: Res; // in house, its room taken away by the Day 0 scenario
let s4Room: string | undefined;
let roomCheck: string | undefined;

describe('Day 0: findings, overrides and the first close', () => {
  it('lists every finding with its severity, records and a way to resolve it', async () => {
    await clock(0);
    s1 = await stay(realToday, 3, true);
    s2 = await stay(realToday, 1, false);
    s3 = await stay(realToday, 1, true);
    s4 = await stay(realToday, 1, true); // loses its room below: a record the audit cannot reconcile
    await folioOf(s4.id);
    s4Room = (
      await admin.query<{ r: string }>(
        'SELECT assigned_room_id AS r FROM app.res_reservation WHERE id = $1',
        [s4.id],
      )
    ).rows[0]?.r;
    // The database refuses an in-house stay without a room, so the invalid record the audit must still
    // catch is simulated by lifting that constraint on this throwaway database (restored below).
    roomCheck = (
      await admin.query<{ d: string }>(
        "SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'res_reservation_check1' AND conrelid = 'app.res_reservation'::regclass",
      )
    ).rows[0]?.d;
    await admin.query('ALTER TABLE app.res_reservation DROP CONSTRAINT res_reservation_check1');
    await asOperator(
      'UPDATE app.res_reservation SET assigned_room_id = NULL, version = version + 1 WHERE id = $1',
      [s4.id],
    );
    const f1 = await folioOf(s1.id);
    // A payment whose folio posting the worker has not made yet: a reconciliation difference.
    expect(
      (
        await call(h, 'POST', `${base()}/folios/${f1.id}/payments`, {
          token: adminA,
          body: { method: 'cash', amount: '2000' },
        })
      ).status,
    ).toBe(201);
    // And a room charge that is missing from a folio (simulated loss), which the audit must post once.
    await admin.query(
      'DELETE FROM app.fol_posting WHERE source_ref = $1 AND folio_id = (SELECT id FROM app.fol_folio WHERE reservation_id = $2)',
      [`room:${realToday}`, s3.id],
    );
    const s = await status();
    const byCode = new Map(s.exceptions.map((e) => [e.code, e]));
    expect(byCode.get('arrivals_pending')).toMatchObject({
      severity: 'blocker',
      count: 1,
      resolved_by: 'no_show_option',
      overridable: false,
    });
    expect(byCode.get('arrivals_pending')?.records[0]).toMatchObject({
      type: 'reservation',
      id: s2.id,
    });
    expect(byCode.get('in_house_without_room')).toMatchObject({
      severity: 'blocker',
      count: 1,
      overridable: true,
      resolved_by: 'override',
    });
    // A difference between M5 and the folios is never something to close over.
    expect(byCode.get('payment_postings_mismatch')).toMatchObject({
      severity: 'blocker',
      overridable: false,
      resolved_by: 'staff',
    });
    expect(byCode.get('room_charges_unposted')).toMatchObject({
      severity: 'info',
      count: 1,
      resolved_by: 'audit',
    });
    for (const e of s.exceptions) {
      expect(e.resolution.length).toBeGreaterThan(5);
      expect(['blocker', 'warning', 'info']).toContain(e.severity);
    }
    expect(s.blockers).toEqual([
      'arrivals_pending',
      'in_house_without_room',
      'payment_postings_mismatch',
    ]);
    expect(s.audit_state).toBe('needs_resolution');
  });

  it('refuses to close over a blocker, an override nobody may give, and a payment mismatch', async () => {
    runnerToken = await userWith('engine-runner', 'night_runner', [
      'frontdesk:night_audit:read',
      'frontdesk:night_audit:run',
      'reservation:read',
      'reservation:stay:manage',
      'folio:read',
    ]);
    const bare = await close({ business_date: realToday, mark_no_shows: true });
    expect(bare.status).toBe(409);
    expect(bare.body.code).toBe('frontdesk.in_house_without_room');
    const withOverride = {
      business_date: realToday,
      mark_no_shows: true,
      overrides: [
        { code: 'in_house_without_room', reason: 'Room being re-keyed; checked by hand' },
      ],
    };
    expect((await close(withOverride, runnerToken)).status).toBe(403); // no override permission
    // The override needs a reason of substance.
    const noReason = await close({
      ...withOverride,
      overrides: [{ code: 'in_house_without_room', reason: ' ' }],
    });
    expect(noReason.status).toBeGreaterThanOrEqual(400);
    // With that blocker overridden the payment mismatch still stops the close, and no override covers it.
    const mismatch = await close({
      ...withOverride,
      overrides: [
        ...withOverride.overrides,
        { code: 'payment_postings_mismatch', reason: 'Please close anyway' },
      ],
    });
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('frontdesk.payment_postings_mismatch');
    expect((await status()).business_date).toBe(realToday);
    expect(
      await count('SELECT count(*)::text AS n FROM app.fd_business_day WHERE property_id = $1', [
        P,
      ]),
    ).toBe(0);
  });

  it('closes with an authorized override: no-show marked, missing night posted once, everything recorded', async () => {
    await drain(); // the worker catches up: the payment is on the folio
    // A room night is missing again (reading the folios restored it), so the audit has it to post.
    await admin.query(
      'DELETE FROM app.fol_posting WHERE source_ref = $1 AND folio_id = (SELECT id FROM app.fol_folio WHERE reservation_id = $2)',
      [`room:${realToday}`, s3.id],
    );
    const closed = await close({
      business_date: realToday,
      mark_no_shows: true,
      overrides: [
        { code: 'in_house_without_room', reason: 'Room being re-keyed; checked by hand' },
      ],
    });
    expect(closed.status).toBe(201);
    expect(closed.body).toMatchObject({
      closed_date: realToday,
      next_business_date: addDays(realToday, 1),
      no_shows_marked: 1,
    });
    expect(closed.body.snapshot_checksum).toMatch(/^[0-9a-f]{64}$/);
    // The no-show is a no-show; the stays in house are untouched.
    const ns = await call<Res>(h, 'GET', `${base()}/reservations/${s2.id}`, { token: adminA });
    expect(ns.body.status).toBe('no_show');
    // The missing night was posted exactly once (no duplicate room charge for either guest).
    for (const id of [s1.id, s3.id]) {
      const f = await folioOf(id);
      expect(
        f.postings.filter((p) => p.kind === 'room_charge' && p.business_date === realToday),
      ).toHaveLength(1);
    }
    // The run and the override are on the record, not hidden.
    const [run] = await runs();
    expect(run).toMatchObject({ business_date: realToday, attempt: 1, status: 'completed' });
    expect(run?.overrides).toMatchObject([{ code: 'in_house_without_room' }]);
    expect(run?.steps.room_charges?.nights_posted).toBe(1);
    const snap = await snapshot(realToday);
    expect(snap.body.figures.reconciliation.discrepancies).toEqual([]);
    expect(snap.body.figures.overrides).toMatchObject([{ code: 'in_house_without_room' }]);
    expect(snap.body.checksum_valid).toBe(true);
    expect(snap.body.postings_unchanged).toBe(true);
    const next = await status();
    expect(next).toMatchObject({ business_date: addDays(realToday, 1), mode: 'business_day' });
    // The room is given back, so later days start without that blocker.
    await asOperator(
      'UPDATE app.res_reservation SET assigned_room_id = $2, version = version + 1 WHERE id = $1',
      [s4.id, s4Room],
    );
    await admin.query(
      `ALTER TABLE app.res_reservation ADD CONSTRAINT res_reservation_check1 ${roomCheck}`,
    );
  });
});

describe('Day 1: reconciliation figures and snapshot integrity', () => {
  let f1: Folio;
  let closedBody: Closed;

  it('reports the day’s revenue, payments, refunds, allowances and balances from the real records', async () => {
    await clock(1);
    f1 = await folioOf(s1.id);
    expect(
      (await postOn(f1.id, { kind: 'charge', description: 'Minibar', amount: '700' })).status,
    ).toBe(201);
    expect(
      (
        await postOn(f1.id, {
          kind: 'allowance',
          description: 'Noise',
          amount: '200',
          reason: 'Noisy room',
        })
      ).status,
    ).toBe(201);
    const pay = await call<{ id: string }>(h, 'POST', `${base()}/folios/${f1.id}/payments`, {
      token: adminA,
      body: { method: 'cash', amount: '2000' },
    });
    expect(pay.status).toBe(201);
    const refund = await call(h, 'POST', `${base()}/payments/${pay.body.id}/refunds`, {
      token: adminA,
      body: { amount: '500', reason: 'Guest overpaid' },
    });
    expect(refund.status).toBe(201);
    await drain();
    const s = await status();
    expect(s.business_date).toBe(addDays(realToday, 1));
    expect(s.reconciliation.discrepancies).toEqual([]);
    expect(s.reconciliation.basis).toBe('live');
    expect(s.reconciliation.currencies).toEqual([
      {
        currency: 'INR',
        room_revenue: '5000.0000',
        other_charges: '700.0000',
        allowances: '-200.0000',
        adjustments: '0.0000',
        net_revenue: '5500.0000',
        payments_posted: '2000.0000',
        refunds_posted: '500.0000',
      },
    ]);
    expect(s.reconciliation.payments_received).toEqual([
      { currency: 'INR', captured: '2000.0000', refunded: '500.0000' },
    ]);
    // Outstanding balances are the in-house folios as they are now, from the folio records themselves.
    const owed = [await folioOf(s1.id), await folioOf(s3.id), await folioOf(s4.id)].reduce(
      (n, f) => n + Number(f.summary.balance),
      0,
    );
    expect(Number(s.reconciliation.outstanding_balances[0]?.amount)).toBe(owed);
    // Tax and outlet revenue are stated as unavailable, never invented.
    expect(s.reconciliation.taxes.status).toBe('not_available');
    expect(s.reconciliation.outlet_revenue.status).toBe('not_integrated');
    // The guest due out today is listed as an expected departure (a warning, not a blocker).
    const due = s.exceptions.find((e) => e.code === 'departures_expected');
    expect(due).toMatchObject({ severity: 'warning', count: 2 });
    expect(due?.records.map((r) => r.id)).toContain(s3.id);
    expect(s.audit_state).toBe('ready');
  });

  it('closes cleanly; the snapshot is final, verifiable and repeatable', async () => {
    const key = uuidv7();
    const closed = await close({ business_date: addDays(realToday, 1) }, adminA, key);
    expect(closed.status).toBe(201);
    closedBody = closed.body;
    expect(closed.body.next_night_charges).toBe('posted');
    expect(closed.body.summary.reconciliation.basis).toBe('snapshot');
    // Same key: the same answer, and nothing is closed twice.
    const replay = await close({ business_date: addDays(realToday, 1) }, adminA, key);
    expect(replay.status).toBe(201);
    expect(replay.body.run_id).toBe(closedBody.run_id);
    expect(
      await count(
        "SELECT count(*)::text AS n FROM app.fd_night_audit_run WHERE property_id = $1 AND status = 'completed'",
        [P],
      ),
    ).toBe(2);
    const snap = await snapshot(addDays(realToday, 1));
    expect(snap.body).toMatchObject({ checksum_valid: true, postings_unchanged: true });
    expect(snap.body.checksum).toBe(closedBody.snapshot_checksum);
    expect((await snapshot(addDays(realToday, 9))).status).toBe(404);
  });

  it('the database refuses to change a snapshot or a closed day', async () => {
    const privilege = async (kind: string, table: string) =>
      (
        await admin.query<{ ok: boolean }>('SELECT has_table_privilege($1, $2, $3) AS ok', [
          'hos_app',
          table,
          kind,
        ])
      ).rows[0]?.ok;
    expect(await privilege('INSERT', 'app.fd_business_day_snapshot')).toBe(true);
    expect(await privilege('UPDATE', 'app.fd_business_day_snapshot')).toBe(false);
    expect(await privilege('DELETE', 'app.fd_business_day_snapshot')).toBe(false);
    expect(await privilege('DELETE', 'app.fd_business_day')).toBe(false);
    await expect(
      admin.query(
        "UPDATE app.fd_business_day SET summary = '{}'::jsonb WHERE property_id = $1 AND status = 'closed'",
        [P],
      ),
    ).rejects.toThrow(/closed business day cannot be changed/);
  });
});

describe('Closed business dates', () => {
  const closedDate = addDays(realToday, 1);
  let f1: Folio;

  it('a posting to a closed date needs its own permission, a reason, fresh MFA, and never the future', async () => {
    await clock(2);
    f1 = await folioOf(s1.id);
    const clerk = await userWith('engine-clerk', 'folio_clerk', [
      'folio:read',
      'folio:posting:manual',
      'reservation:read',
    ]);
    const charge = {
      kind: 'charge',
      description: 'Late minibar',
      amount: '300',
      business_date: closedDate,
    };
    const noPermission = await postOn(f1.id, { ...charge, reason: 'Found on a receipt' }, clerk);
    expect(noPermission.status).toBe(403);
    const noReason = await postOn(f1.id, charge);
    expect(noReason.status).toBe(400);
    const noMfa = await token(h.staff, 'engine-admin', { expiresIn: '72h', mfa: false });
    expect((await postOn(f1.id, { ...charge, reason: 'Found on a receipt' }, noMfa)).status).toBe(
      403,
    );
    const future = await postOn(f1.id, {
      ...charge,
      business_date: addDays(realToday, 5),
      reason: 'Prepaid extra',
    });
    expect(future.status).toBe(409);
    expect(future.body.code).toBe('folio.posting_date_in_future');
    expect((await folioOf(s1.id)).postings.some((p) => p.description === 'Late minibar')).toBe(
      false,
    );
  });

  it('an authorized correction lands on the closed date with an immutable trail; the snapshot does not change', async () => {
    const before = await snapshot(closedDate);
    const posted = await postOn(f1.id, {
      kind: 'charge',
      description: 'Late minibar',
      amount: '300',
      business_date: closedDate,
      reason: 'Receipt found after the audit',
    });
    expect(posted.status).toBe(201);
    expect(posted.body.business_date).toBe(closedDate);
    const trail = await admin.query<{
      payload: {
        posted_to_business_date: { after: string };
        reason: { after: string };
        entered_on_business_date: { after: string };
      };
    }>(
      "SELECT payload FROM audit.audit_record WHERE action = 'folio.posting.backdated' AND entity_id = $1",
      [f1.id],
    );
    expect(trail.rows).toHaveLength(1);
    expect(trail.rows[0]?.payload).toMatchObject({
      posted_to_business_date: { after: closedDate },
      entered_on_business_date: { after: addDays(realToday, 2) },
      reason: { after: 'Receipt found after the audit' },
    });
    const after = await snapshot(closedDate);
    expect(after.body.checksum).toBe(before.body.checksum); // the snapshot never moves
    expect(after.body.checksum_valid).toBe(true);
    expect(after.body.postings_unchanged).toBe(false); // the difference is visible, with its audit record
  });

  it('a reversal of a posting on a closed date is posted on the open date; the original stays as it was', async () => {
    const f = await folioOf(s1.id);
    const original = f.postings.find(
      (p) => p.kind === 'charge' && p.business_date === closedDate && p.amount === '700.0000',
    );
    expect(original).toBeDefined();
    const reversed = await call<Posting & { corrects_posting_id?: string }>(
      h,
      'POST',
      `${base()}/folios/${f.id}/postings/${original?.id}/reverse`,
      { token: adminA, body: { reason: 'Charged in error' }, idempotencyKey: uuidv7() },
    );
    expect(reversed.status).toBe(201);
    expect(reversed.body).toMatchObject({ kind: 'reversal', business_date: addDays(realToday, 2) });
    const after = (await folioOf(s1.id)).postings.find((p) => p.id === original?.id);
    expect(after).toMatchObject({ business_date: closedDate, amount: '700.0000' });
  });

  it('tampering with a stored snapshot is detected', async () => {
    await admin.query(
      "UPDATE app.fd_business_day_snapshot SET figures = jsonb_set(figures, '{in_house_after_close}', '99') WHERE property_id = $1 AND business_date = $2",
      [P, closedDate],
    );
    expect((await snapshot(closedDate)).body.checksum_valid).toBe(false);
  });
});

describe('Failure, retry, concurrency and recovery', () => {
  const dayNow = () => addDays(realToday, 2);

  it('a failed run leaves the date where it was, says why, and a retry does not duplicate anything', async () => {
    await clock(2);
    const target = (await status()).business_date;
    expect(target).toBe(dayNow());
    // A night with no charge, so the audit has real work to do before the failure.
    await admin.query(
      'DELETE FROM app.fol_posting WHERE source_ref = $1 AND folio_id = (SELECT id FROM app.fol_folio WHERE reservation_id = $2)',
      [`room:${target}`, s1.id],
    );
    // The step that builds the day's figures fails, after the no-show and room-night steps have run.
    vi.spyOn(
      services.nightAudit as unknown as { figures: () => unknown },
      'figures',
    ).mockImplementationOnce(() => {
      throw new Error('simulated failure while building the snapshot');
    });
    const failed = await close({ business_date: target });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect((await status()).business_date).toBe(target);
    expect(
      await count(
        'SELECT count(*)::text AS n FROM app.fd_business_day_snapshot WHERE property_id = $1 AND business_date = $2',
        [P, target],
      ),
    ).toBe(0);
    let list = await runs();
    expect(list[0]).toMatchObject({
      business_date: target,
      attempt: 1,
      status: 'failed',
      error_code: 'frontdesk.audit_step_failed',
    });
    expect(list[0]?.error_detail).toContain('simulated failure');
    expect(list[0]?.steps).toHaveProperty('room_charges');
    expect((await status()).audit_state).toBe('last_attempt_failed');
    // Retry: it succeeds, as attempt 2, and the night already charged is not charged again.
    const retried = await close({ business_date: target });
    expect(retried.status).toBe(201);
    list = await runs();
    expect(
      list.filter((r) => r.business_date === target).map((r) => [r.attempt, r.status]),
    ).toEqual([
      [2, 'completed'],
      [1, 'failed'],
    ]);
    const f = await folioOf(s1.id);
    expect(
      f.postings.filter((p) => p.kind === 'room_charge' && p.business_date === target),
    ).toHaveLength(1);
  });

  it('a failure inside the final transaction rolls everything back: no snapshot, no new day, same date', async () => {
    await clock(3);
    const target = (await status()).business_date;
    expect(target).toBe(addDays(realToday, 3));
    const original = services.idempotency.run.bind(services.idempotency);
    vi.spyOn(services.idempotency, 'run').mockImplementationOnce(async (...args) => {
      await original(...args); // every write of the advance is executed...
      throw new Error('simulated crash before commit'); // ...and none is kept
    });
    const failed = await close({ business_date: target });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect((await status()).business_date).toBe(target);
    expect(
      await count(
        'SELECT count(*)::text AS n FROM app.fd_business_day WHERE property_id = $1 AND business_date = $2',
        [P, addDays(target, 1)],
      ),
    ).toBe(0);
    expect(
      await count(
        'SELECT count(*)::text AS n FROM app.fd_business_day_snapshot WHERE property_id = $1 AND business_date = $2',
        [P, target],
      ),
    ).toBe(0);
    expect((await runs())[0]).toMatchObject({ status: 'failed', attempt: 1 });
    expect((await close({ business_date: target })).status).toBe(201);
    expect((await status()).business_date).toBe(addDays(target, 1));
  });

  it('a no-show is processed once, however many attempts it takes', async () => {
    await clock(4);
    const target = (await status()).business_date;
    const late = await stay(target, 1, false); // due today, never arrives
    vi.spyOn(services.reservations, 'chargeableReservations').mockImplementationOnce(() =>
      Promise.reject(new Error('simulated failure after the no-show step')),
    );
    const failed = await close({ business_date: target, mark_no_shows: true });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(
      (await call<Res>(h, 'GET', `${base()}/reservations/${late.id}`, { token: adminA })).body
        .status,
    ).toBe('no_show');
    const retried = await close({ business_date: target, mark_no_shows: true });
    expect(retried.status).toBe(201);
    expect(retried.body.no_shows_marked).toBe(1); // the earlier attempt's work is counted, not repeated
    expect(
      await count(
        "SELECT count(*)::text AS n FROM audit.audit_record WHERE entity_id = $1 AND action = 'reservation.no_show'",
        [late.id],
      ),
    ).toBe(1);
  });

  it('only one audit runs at a time; a stalled run is recovered, a live one is respected', async () => {
    await clock(5);
    const target = (await status()).business_date;
    const insertRunning = (heartbeat: Date) =>
      admin.query(
        `INSERT INTO app.fd_night_audit_run
           (id, organization_id, property_id, business_date, attempt, status, started_at, started_by, heartbeat_at, mark_no_shows)
         VALUES ($1, $2, $3, $4, 99, 'running', $5, $6, $5, false)`,
        [uuidv7(), orgA, P, target, heartbeat, uuidv7()],
      );
    await insertRunning(new Date());
    const blocked = await close({ business_date: target });
    expect(blocked.status).toBe(409);
    expect(blocked.body.code).toBe('frontdesk.night_audit_in_progress');
    expect((await status()).audit_state).toBe('running');
    // The same run stops reporting progress: the next attempt recovers it.
    await admin.query(
      "UPDATE app.fd_night_audit_run SET heartbeat_at = heartbeat_at - interval '10 minutes' WHERE status = 'running' AND property_id = $1",
      [P],
    );
    const recovered = await close({ business_date: target });
    expect(recovered.status).toBe(201);
    const stalled = (await runs()).find((r) => r.attempt === 99);
    expect(stalled).toMatchObject({ status: 'failed', error_code: 'frontdesk.interrupted' });
    expect(
      await count(
        "SELECT count(*)::text AS n FROM app.fd_night_audit_run WHERE property_id = $1 AND status = 'running'",
        [P],
      ),
    ).toBe(0);
  });

  it('simultaneous attempts: exactly one closes the day', async () => {
    await clock(6);
    const target = (await status()).business_date;
    const results = await Promise.all([
      close({ business_date: target }),
      close({ business_date: target }),
      close({ business_date: target }),
      close({ business_date: target }),
    ]);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(3);
    expect(
      await count(
        "SELECT count(*)::text AS n FROM app.fd_night_audit_run WHERE property_id = $1 AND business_date = $2 AND status = 'completed'",
        [P, target],
      ),
    ).toBe(1);
    expect(
      await count(
        'SELECT count(*)::text AS n FROM app.fd_business_day_snapshot WHERE property_id = $1 AND business_date = $2',
        [P, target],
      ),
    ).toBe(1);
  });
});

describe('Access and isolation', () => {
  it('runs and snapshots are readable by the read permission only, and not across organizations', async () => {
    await clock(7);
    const reader = await userWith('engine-reader', 'night_reader', [
      'frontdesk:night_audit:read',
      'reservation:read',
      'folio:read',
    ]);
    const date = addDays(realToday, 1);
    expect((await snapshot(date, reader)).status).toBe(200);
    expect((await runs(reader)).length).toBeGreaterThan(0);
    const nobody = await token(h.staff, 'engine-nobody', { expiresIn: '72h' });
    expect((await snapshot(date, nobody)).status).toBeGreaterThanOrEqual(403);
    const { adminToken: other } = await provisionTenant(h, [uuidv7()], 'engine-admin-b');
    expect((await snapshot(date, other)).status).toBe(404);
    const foreignRuns = await call(h, 'GET', `${base()}/front-desk/night-audit/runs`, {
      token: other,
    });
    expect(foreignRuns.status).toBe(404);
    // The reader can see but not close, and cannot override.
    const s = await status(P, reader);
    expect((await close({ business_date: s.business_date }, reader)).status).toBe(403);
  });
});

describe('Business dates in different time zones', () => {
  const instant = (iso: string) => {
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true, advanceTimeDelta: 5 });
    vi.setSystemTime(new Date(iso));
  };
  const fresh = async () => {
    adminA = await token(h.staff, 'engine-admin', { expiresIn: '72h' });
  };

  it('the property’s own calendar decides the date, not UTC: the same instant is two dates', async () => {
    instant('2027-03-10T18:29:30.000Z'); // 23:59:30 in Kolkata, 08:29:30 in Honolulu, 18:29:30 UTC
    await fresh();
    const [pk, ph, p] = await Promise.all([status(PK), status(PH), status(PU)]);
    expect([pk.calendar_date, ph.calendar_date, p.calendar_date]).toEqual([
      '2027-03-10',
      '2027-03-10',
      '2027-03-10',
    ]);
    expect([pk.time_zone, ph.time_zone, p.time_zone]).toEqual([
      'Asia/Kolkata',
      'Pacific/Honolulu',
      'UTC',
    ]);
    // Midnight in Kolkata: the calendar turns for that property only.
    instant('2027-03-10T18:30:00.000Z');
    await fresh();
    const [pk2, ph2, p2] = await Promise.all([status(PK), status(PH), status(PU)]);
    expect([pk2.business_date, ph2.business_date, p2.business_date]).toEqual([
      '2027-03-11',
      '2027-03-10',
      '2027-03-10',
    ]);
  });

  it('closing one property moves only its business date, and it can run ahead of the calendar', async () => {
    const closed = await close({ business_date: '2027-03-11' }, adminA, uuidv7(), PK);
    expect(closed.status).toBe(201);
    // The first day of a property began at the start of its own calendar date (00:00 Kolkata = 18:30 UTC the day before).
    const { rows } = await admin.query<{ opened_at: Date; time_zone: string }>(
      "SELECT opened_at, time_zone FROM app.fd_business_day WHERE property_id = $1 AND business_date = '2027-03-11'",
      [PK],
    );
    expect(rows[0]?.opened_at.toISOString()).toBe('2027-03-10T18:30:00.000Z');
    expect(rows[0]?.time_zone).toBe('Asia/Kolkata');
    const [pk, ph, p] = await Promise.all([status(PK), status(PH), status(PU)]);
    expect(pk).toMatchObject({
      business_date: '2027-03-12',
      calendar_date: '2027-03-11',
      can_close: false,
      audit_state: 'not_yet_due',
    });
    expect(ph.business_date).toBe('2027-03-10');
    expect(p.business_date).toBe('2027-03-10');
    // It cannot be closed early, only when the property's calendar reaches it.
    const early = await close({ business_date: '2027-03-12' }, adminA, uuidv7(), PK);
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('frontdesk.business_day_in_future');
  });

  it('the next midnight in the property’s zone, not in UTC, makes the next date closable', async () => {
    instant('2027-03-11T18:29:59.000Z'); // 23:59:59 in Kolkata
    await fresh();
    expect((await status(PK)).can_close).toBe(false);
    instant('2027-03-11T18:30:00.000Z'); // 00:00:00 on the 12th in Kolkata, still the 11th in UTC
    await fresh();
    const pk = await status(PK);
    expect(pk).toMatchObject({
      business_date: '2027-03-12',
      calendar_date: '2027-03-12',
      can_close: true,
    });
    const closed = await close({ business_date: '2027-03-12' }, adminA, uuidv7(), PK);
    expect(closed.status).toBe(201);
    expect((await status(PK)).business_date).toBe('2027-03-13');
    // Honolulu is a day behind Kolkata at this instant and has never been closed: it follows its own calendar.
    expect((await status(PH)).business_date).toBe('2027-03-11');
  });

  it('properties are isolated: closing one does not create or change another’s days', async () => {
    expect(
      await count('SELECT count(*)::text AS n FROM app.fd_business_day WHERE property_id = $1', [
        PH,
      ]),
    ).toBe(0);
    expect(
      await count(
        "SELECT count(*)::text AS n FROM app.fd_business_day WHERE property_id = $1 AND status = 'open'",
        [PK],
      ),
    ).toBe(1);
  });
});
