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
 * F1 Folio Management (SPEC_F1 draft): folio per reservation opened at check-in, automatic room-night
 * charges (idempotent), manual charges and allowances, reversal and transfer at most once,
 * append-only postings, close at zero balance, permissions and tenant isolation.
 */
const urls = inject('hosDb');
let h: Harness;
let admin: pg.Pool;
const P = uuidv7();
let orgA: string;
let orgB: string;
let adminA: string;
let adminB: string;
let guestId: string;
let std: string;
let plan: string;
const roomIds: string[] = [];
const base = () => `/v1/organizations/${orgA}/properties/${P}`;
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

interface Folio {
  id: string;
  status: string;
  version: number;
  currency: string;
  postings: {
    id: string;
    kind: string;
    amount: string;
    corrected: boolean;
    business_date: string;
  }[];
  summary: { charges: string; allowances: string; payments: string; balance: string };
  code?: string;
}
interface Reservation {
  id: string;
  version: number;
  status: string;
}

async function checkedIn(arrival: number, departure: number, room: number): Promise<string> {
  const r = await call<Reservation>(h, 'POST', `${base()}/reservations`, {
    token: adminA,
    body: {
      guest_id: guestId,
      room_type_id: std,
      rate_plan_id: plan,
      arrival: day(arrival),
      departure: day(departure),
      adults: 1,
      source: 'phone',
      // A stay that began before today needs a reason (decision D-2); the administrator may back-date.
      ...(arrival < 0 ? { backdated_reason: 'Test: stay that began before today' } : {}),
    },
  });
  expect(r.body.status).toBe('confirmed');
  const assigned = await call<Reservation>(
    h,
    'POST',
    `${base()}/reservations/${r.body.id}/room-assignment`,
    {
      token: adminA,
      body: { room_id: roomIds[room] },
      headers: { 'if-match': `"${r.body.version}"` },
    },
  );
  const inHouse = await call<Reservation>(
    h,
    'POST',
    `${base()}/reservations/${r.body.id}/check-in`,
    {
      token: adminA,
      headers: { 'if-match': `"${assigned.body.version}"` },
    },
  );
  expect(inHouse.body.status).toBe('in_house');
  return r.body.id;
}
const folioOf = (reservationId: string, tokenValue = adminA) =>
  call<Folio>(h, 'GET', `${base()}/reservations/${reservationId}/folio`, { token: tokenValue });
const post = (folioId: string, body: Record<string, unknown>, tokenValue = adminA) =>
  call<{ id: string; amount: string; code?: string }>(
    h,
    'POST',
    `${base()}/folios/${folioId}/postings`,
    { token: tokenValue, body },
  );

beforeAll(async () => {
  h = await startHarness(urls);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(h, [P], 'folio-admin-a'));
  ({ organizationId: orgB, adminToken: adminB } = await provisionTenant(
    h,
    [uuidv7()],
    'folio-admin-b',
  ));
  std = (
    await call<{ id: string }>(h, 'POST', `${base()}/room-types`, {
      token: adminA,
      body: { code: 'STD', name: 'Standard', max_occupancy: 2 },
    })
  ).body.id;
  for (let i = 1; i <= 9; i += 1)
    roomIds.push(
      (
        await call<{ id: string }>(h, 'POST', `${base()}/rooms`, {
          token: adminA,
          body: { room_type_id: std, number: `10${i}` },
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
    body: { rate_plan_id: plan, room_type_id: std, from: day(-10), to: day(30), amount: '5000' },
  });
  guestId = (
    await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/guests`, {
      token: adminA,
      body: { given_name: 'Folio', family_name: 'Guest' },
    })
  ).body.id;
});
afterAll(async () => {
  await admin.end();
  await h.close();
});

describe('Folios and postings', () => {
  it('no folio before check-in; at check-in, every begun night is charged exactly once, even under concurrent reads', async () => {
    const r = await call<Reservation>(h, 'POST', `${base()}/reservations`, {
      token: adminA,
      body: {
        guest_id: guestId,
        room_type_id: std,
        rate_plan_id: plan,
        arrival: day(5),
        departure: day(6),
        adults: 1,
        source: 'phone',
      },
    });
    const early = await folioOf(r.body.id);
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('folio.not_open_before_check_in');

    const id = await checkedIn(-2, 2, 0);
    const reads = await Promise.all(Array.from({ length: 5 }, () => folioOf(id)));
    expect(reads.every((x) => x.status === 200)).toBe(true);
    const folio = (await folioOf(id)).body;
    expect(folio.postings.map((p) => p.business_date)).toEqual([day(-2), day(-1), day(0)]);
    expect(folio.postings.every((p) => p.kind === 'room_charge' && p.amount === '5000.0000')).toBe(
      true,
    );
    expect(folio.summary).toEqual({
      charges: '15000.0000',
      allowances: '0.0000',
      payments: '0.0000',
      balance: '15000.0000',
    });
    expect(folio.currency).toBe('INR');
  });

  it('manual charge and allowance; reversal happens at most once, even concurrently', async () => {
    const folio = (await folioOf(await checkedIn(0, 1, 1))).body;
    const charge = await post(folio.id, {
      kind: 'charge',
      description: 'Minibar',
      amount: '250.5',
    });
    expect(charge.status).toBe(201);
    expect(
      (await post(folio.id, { kind: 'allowance', description: 'Goodwill', amount: '100' })).status,
    ).toBe(400);
    expect(
      (await post(folio.id, { kind: 'charge', description: 'Bad', amount: '-5' })).status,
    ).toBe(400);
    const allowance = await post(folio.id, {
      kind: 'allowance',
      description: 'Goodwill',
      amount: '100',
      reason: 'Late room',
    });
    expect(allowance.body.amount).toBe('-100.0000');
    const reversals = await Promise.all(
      Array.from({ length: 3 }, () =>
        call<{ code?: string }>(
          h,
          'POST',
          `${base()}/folios/${folio.id}/postings/${charge.body.id}/reverse`,
          {
            token: adminA,
            body: { reason: 'Posted to wrong room' },
          },
        ),
      ),
    );
    expect(reversals.filter((x) => x.status === 201)).toHaveLength(1);
    expect(
      reversals
        .filter((x) => x.status === 409)
        .every((x) => x.body.code === 'folio.posting_already_corrected'),
    ).toBe(true);
    const view = (await call<Folio>(h, 'GET', `${base()}/folios/${folio.id}`, { token: adminA }))
      .body;
    expect(view.summary).toEqual({
      charges: '5000.0000',
      allowances: '-100.0000',
      payments: '0.0000',
      balance: '4900.0000',
    });
    expect(view.postings.find((p) => p.id === charge.body.id)?.corrected).toBe(true);
  });

  it('transfer moves a posting once; a transferred posting cannot also be reversed', async () => {
    const from = (await folioOf(await checkedIn(0, 1, 2))).body;
    const to = (await folioOf(await checkedIn(0, 1, 3))).body;
    const charge = await post(from.id, { kind: 'charge', description: 'Dinner', amount: '1200' });
    const moved = await call(
      h,
      'POST',
      `${base()}/folios/${from.id}/postings/${charge.body.id}/transfer`,
      {
        token: adminA,
        body: { to_folio_id: to.id, reason: 'Guest asked to charge the other room' },
      },
    );
    expect(moved.status).toBe(201);
    const again = await call<{ code?: string }>(
      h,
      'POST',
      `${base()}/folios/${from.id}/postings/${charge.body.id}/transfer`,
      {
        token: adminA,
        body: { to_folio_id: to.id, reason: 'twice' },
      },
    );
    expect(again.status).toBe(409);
    const reverse = await call(
      h,
      'POST',
      `${base()}/folios/${from.id}/postings/${charge.body.id}/reverse`,
      {
        token: adminA,
        body: { reason: 'after transfer' },
      },
    );
    expect(reverse.status).toBe(409);
    const a = (await call<Folio>(h, 'GET', `${base()}/folios/${from.id}`, { token: adminA })).body;
    const b = (await call<Folio>(h, 'GET', `${base()}/folios/${to.id}`, { token: adminA })).body;
    expect(a.summary.balance).toBe('5000.0000');
    expect(b.summary.balance).toBe('6200.0000');
  });

  it('postings are append-only; a folio closes only at zero balance, then refuses postings', async () => {
    const privileges = await admin.query<{ upd: boolean; del: boolean }>(
      "SELECT has_table_privilege('hos_app', 'app.fol_posting', 'UPDATE') AS upd, has_table_privilege('hos_app', 'app.fol_posting', 'DELETE') AS del",
    );
    expect(privileges.rows[0]).toEqual({ upd: false, del: false });
    const folio = (await folioOf(await checkedIn(0, 1, 4))).body;
    const notZero = await call<{ code?: string }>(h, 'POST', `${base()}/folios/${folio.id}/close`, {
      token: adminA,
      headers: { 'if-match': `"${folio.version}"` },
    });
    expect(notZero.body.code).toBe('folio.balance_not_zero');
    const roomCharge = folio.postings[0];
    await call(h, 'POST', `${base()}/folios/${folio.id}/postings/${roomCharge?.id}/reverse`, {
      token: adminA,
      body: { reason: 'Complimentary stay' },
    });
    const closed = await call<Folio>(h, 'POST', `${base()}/folios/${folio.id}/close`, {
      token: adminA,
      headers: { 'if-match': `"${folio.version}"` },
    });
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe('closed');
    const late = await post(folio.id, { kind: 'charge', description: 'Late', amount: '10' });
    expect(late.status).toBe(409);
  });

  it('another organization cannot read a folio; manual postings need their own permissions', async () => {
    const folio = (await folioOf(await checkedIn(0, 1, 5))).body;
    expect((await call(h, 'GET', `${base()}/folios/${folio.id}`, { token: adminB })).status).toBe(
      404,
    );
    expect(
      (
        await call(h, 'GET', `/v1/organizations/${orgB}/properties/${P}/folios/${folio.id}`, {
          token: adminB,
        })
      ).status,
    ).toBe(404);
    // A cashier with read and manual charges, but not adjustments.
    const role = await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/roles`, {
      token: adminA,
      body: {
        code: 'cashier',
        name: 'Cashier',
        permissions: ['folio:read', 'folio:posting:manual'],
      },
    });
    const invited = await call<{ user: { id: string }; invitation: { token: string } }>(
      h,
      'POST',
      `/v1/organizations/${orgA}/users`,
      {
        token: adminA,
        body: { display_name: 'cashier', realm: 'hotel_employee' },
      },
    );
    const cashier = await token(h.staff, 'cashier-user');
    await call(h, 'POST', `/v1/organizations/${orgA}/invitations/accept`, {
      token: cashier,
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
    expect(
      (await post(folio.id, { kind: 'charge', description: 'Laundry', amount: '80' }, cashier))
        .status,
    ).toBe(201);
    expect(
      (
        await post(
          folio.id,
          { kind: 'allowance', description: 'Discount', amount: '80', reason: 'x' },
          cashier,
        )
      ).status,
    ).toBe(403);
  });

  it('adjustments and transfers are privileged: they need fresh MFA (charges do not)', async () => {
    const folio = (await folioOf(await checkedIn(0, 1, 7))).body;
    const passwordOnly = await token(h.staff, 'folio-admin-a', { mfa: false });
    expect(
      (await post(folio.id, { kind: 'charge', description: 'Spa', amount: '900' }, passwordOnly))
        .status,
    ).toBe(201);
    const allowance = await post(
      folio.id,
      { kind: 'allowance', description: 'Goodwill', amount: '50', reason: 'x' },
      passwordOnly,
    );
    expect(allowance.status).toBe(403);
    expect(allowance.body.code).toBe('iam.mfa_required');
    expect(
      (
        await post(folio.id, {
          kind: 'allowance',
          description: 'Goodwill',
          amount: '50',
          reason: 'x',
        })
      ).status,
    ).toBe(201);
  });

  it('the worker posts due room nights for in-house guests without anyone opening the folio', async () => {
    const id = await checkedIn(-1, 1, 6);
    const worker = new WorkerRuntime(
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
      expect(await worker.runFolioPosting()).toBeGreaterThanOrEqual(1);
      await worker.runFolioPosting(); // a second pass posts nothing new
    } finally {
      await worker.stop();
    }
    const postings = await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.fol_posting p JOIN app.fol_folio f ON f.id = p.folio_id WHERE f.reservation_id = $1 AND p.kind = 'room_charge'",
      [id],
    );
    expect(postings.rows[0]?.n).toBe(2);
    const audit = await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit.audit_record a JOIN app.fol_folio f ON f.id = a.entity_id WHERE f.reservation_id = $1 AND a.action = 'folio.posting.room_charge'",
      [id],
    );
    expect(audit.rows[0]?.n).toBe(2);
  });
});
