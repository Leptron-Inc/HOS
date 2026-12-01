import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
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
 * M5 Payment Management (SPEC_M5 draft) with F1 postings: offline payments, provider-neutral online
 * payments through the local test provider, refunds that never exceed the captured amount (also
 * under concurrency), MFA for refunds, idempotency, folio balance and close, tenant isolation.
 */
const urls = inject('hosDb');
let h: Harness;
let services: PlatformServices;
let admin: pg.Pool;
const P = uuidv7();
let orgA: string;
let adminA: string;
let adminB: string;
let guestId: string;
let std: string;
let plan: string;
let roomIndex = 0;
const roomIds: string[] = [];
const base = () => `/v1/organizations/${orgA}/properties/${P}`;
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

interface Payment {
  id: string;
  status: string;
  amount: string;
  refunded_amount: string;
  code?: string;
}
interface Folio {
  id: string;
  version: number;
  status: string;
  postings: { kind: string; amount: string }[];
  summary: { charges: string; payments: string; balance: string };
}

async function folioForNewStay(): Promise<Folio> {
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
  const assigned = await call<{ version: number }>(
    h,
    'POST',
    `${base()}/reservations/${r.body.id}/room-assignment`,
    {
      token: adminA,
      body: { room_id: roomIds[roomIndex++] },
      headers: { 'if-match': `"${r.body.version}"` },
    },
  );
  await call(h, 'POST', `${base()}/reservations/${r.body.id}/check-in`, {
    token: adminA,
    headers: { 'if-match': `"${assigned.body.version}"` },
  });
  return (
    await call<Folio>(h, 'GET', `${base()}/reservations/${r.body.id}/folio`, { token: adminA })
  ).body;
}
const pay = (folioId: string, body: Record<string, unknown>, key = uuidv7(), tokenValue = adminA) =>
  call<Payment>(h, 'POST', `${base()}/folios/${folioId}/payments`, {
    token: tokenValue,
    body,
    idempotencyKey: key,
  });
const refund = (paymentId: string, amount: string, tokenValue = adminA) =>
  call<{ id: string; status: string; code?: string }>(
    h,
    'POST',
    `${base()}/payments/${paymentId}/refunds`,
    {
      token: tokenValue,
      body: { amount, reason: 'Guest overpaid' },
    },
  );
const folio = async (id: string) =>
  (await call<Folio>(h, 'GET', `${base()}/folios/${id}`, { token: adminA })).body;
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

beforeAll(async () => {
  h = await startHarness(urls);
  services = h.app.get(PlatformServices);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(h, [P], 'pay-admin-a'));
  ({ adminToken: adminB } = await provisionTenant(h, [uuidv7()], 'pay-admin-b'));
  std = (
    await call<{ id: string }>(h, 'POST', `${base()}/room-types`, {
      token: adminA,
      body: { code: 'STD', name: 'Standard', max_occupancy: 2 },
    })
  ).body.id;
  for (let i = 1; i <= 10; i += 1)
    roomIds.push(
      (
        await call<{ id: string }>(h, 'POST', `${base()}/rooms`, {
          token: adminA,
          body: { room_type_id: std, number: `2${i}` },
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
    body: { rate_plan_id: plan, room_type_id: std, from: day(-3), to: day(10), amount: '5000' },
  });
  guestId = (
    await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/guests`, {
      token: adminA,
      body: { given_name: 'Pay', family_name: 'Guest' },
    })
  ).body.id;
});
afterAll(async () => {
  await admin.end();
  await h.close();
});

describe('Offline payments and the folio', () => {
  it('a cash payment is captured, posted once to the folio, and settles it so it can close', async () => {
    const f = await folioForNewStay();
    expect(f.summary.balance).toBe('5000.0000');
    const key = uuidv7();
    const cash = await pay(f.id, { method: 'cash', amount: '5000', reference: 'R-001' }, key);
    expect(cash.status).toBe(201);
    expect(cash.body.status).toBe('captured');
    expect(
      (await pay(f.id, { method: 'cash', amount: '5000', reference: 'R-001' }, key)).body.id,
    ).toBe(cash.body.id);
    await drain();
    await drain(); // repeated delivery posts nothing new
    const settled = await folio(f.id);
    expect(settled.postings.filter((p) => p.kind === 'payment')).toEqual([
      expect.objectContaining({ amount: '-5000.0000' }),
    ]);
    expect(settled.summary).toMatchObject({
      charges: '5000.0000',
      payments: '-5000.0000',
      balance: '0.0000',
    });
    const closed = await call<Folio>(h, 'POST', `${base()}/folios/${f.id}/close`, {
      token: adminA,
      headers: { 'if-match': `"${settled.version}"` },
    });
    expect(closed.body.status).toBe('closed');
    expect((await pay(f.id, { method: 'cash', amount: '1' })).status).toBe(409);
  });

  it('refuses amounts the currency cannot represent, and other organizations', async () => {
    const f = await folioForNewStay();
    expect((await pay(f.id, { method: 'cash', amount: '10.123' })).status).toBe(400);
    expect((await pay(f.id, { method: 'cash', amount: '10' }, uuidv7(), adminB)).status).toBe(404);
    expect(
      (await call(h, 'GET', `${base()}/folios/${f.id}/payments`, { token: adminB })).status,
    ).toBe(404);
  });
});

describe('Refunds', () => {
  it('concurrent refunds never exceed the captured amount', async () => {
    const f = await folioForNewStay();
    const p = (await pay(f.id, { method: 'card_terminal', amount: '5000' })).body;
    const results = await Promise.all(Array.from({ length: 5 }, () => refund(p.id, '2000')));
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(
      results
        .filter((r) => r.status === 409)
        .every((r) => r.body.code === 'payment.refund_exceeds_captured'),
    ).toBe(true);
    const stored = await admin.query<{ refunded: string }>(
      'SELECT refunded_amount::text AS refunded FROM app.pay_payment WHERE id = $1',
      [p.id],
    );
    expect(stored.rows[0]?.refunded).toBe('4000.0000');
    expect((await refund(p.id, '1000.01')).status).toBe(409);
    expect((await refund(p.id, '1000')).status).toBe(201);
    await drain();
    const after = await folio(f.id);
    expect(after.postings.filter((x) => x.kind === 'refund')).toHaveLength(3);
    expect(after.summary.payments).toBe('0.0000');
  });

  it('refunds are privileged: password-only sign-in is refused', async () => {
    const f = await folioForNewStay();
    const p = (await pay(f.id, { method: 'cash', amount: '100' })).body;
    const passwordOnly = await token(h.staff, 'pay-admin-a', { mfa: false });
    const denied = await refund(p.id, '50', passwordOnly);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('iam.mfa_required');
  });
});

describe('Online payments (provider-neutral, local test provider)', () => {
  it('order → verified completion → captured; forged proofs change nothing; retries are idempotent', async () => {
    const provider = services.testPaymentProvider;
    if (provider === null) throw new Error('test provider missing');
    const f = await folioForNewStay();
    const key = uuidv7();
    const start = await call<{ payment: Payment; client: { order_id: string } }>(
      h,
      'POST',
      `${base()}/folios/${f.id}/online-payments`,
      {
        token: adminA,
        body: { amount: '5000', provider: 'test' },
        idempotencyKey: key,
      },
    );
    expect(start.status).toBe(201);
    expect(start.body.payment.status).toBe('pending');
    const replay = await call<{ payment: Payment }>(
      h,
      'POST',
      `${base()}/folios/${f.id}/online-payments`,
      {
        token: adminA,
        body: { amount: '5000', provider: 'test' },
        idempotencyKey: key,
      },
    );
    expect(replay.body.payment.id).toBe(start.body.payment.id);
    const id = start.body.payment.id;
    const forged = await call<{ code?: string }>(h, 'POST', `${base()}/payments/${id}/complete`, {
      token: adminA,
      body: { proof: { payment_ref: 'test_pay_x', signature: 'f'.repeat(64) } },
    });
    expect(forged.body.code).toBe('payment.proof_invalid');
    const proof = provider.simulateCheckout(start.body.client.order_id);
    const done = await call<Payment>(h, 'POST', `${base()}/payments/${id}/complete`, {
      token: adminA,
      body: { proof },
    });
    expect(done.body.status).toBe('captured');
    const again = await call<Payment>(h, 'POST', `${base()}/payments/${id}/complete`, {
      token: adminA,
      body: { proof },
    });
    expect(again.body.status).toBe('captured');
    // The same provider payment cannot be attached to a second HOS payment. (Payments may not exceed
    // what is owed, so the folio first gets a further charge for the second online payment.)
    await call(h, 'POST', `${base()}/folios/${f.id}/postings`, {
      token: adminA,
      body: { kind: 'charge', description: 'Minibar', amount: '10' },
    });
    const other = await call<{ payment: Payment }>(
      h,
      'POST',
      `${base()}/folios/${f.id}/online-payments`,
      {
        token: adminA,
        body: { amount: '10', provider: 'test' },
      },
    );
    const reused = await call<{ code?: string }>(
      h,
      'POST',
      `${base()}/payments/${other.body.payment.id}/complete`,
      {
        token: adminA,
        body: { proof },
      },
    );
    expect(reused.status).toBe(409);
    // Online refund goes through the provider.
    const r = await refund(id, '2000');
    expect(r.body.status).toBe('succeeded');
    await drain();
    expect((await folio(f.id)).summary.balance).toBe('2010.0000');
  });

  it('a declined payment is failed and posts nothing', async () => {
    const f = await folioForNewStay();
    const start = await call<{ payment: Payment }>(
      h,
      'POST',
      `${base()}/folios/${f.id}/online-payments`,
      {
        token: adminA,
        body: { amount: '5000', provider: 'test' },
      },
    );
    const declined = await call<Payment>(
      h,
      'POST',
      `${base()}/payments/${start.body.payment.id}/complete`,
      {
        token: adminA,
        body: { proof: { decline: 'true' } },
      },
    );
    expect(declined.body.status).toBe('failed');
    await drain();
    expect((await folio(f.id)).summary.payments).toBe('0.0000');
    expect(
      (
        await call(h, 'POST', `${base()}/folios/${f.id}/online-payments`, {
          token: adminA,
          body: { amount: '1', provider: 'unknown' },
        })
      ).status,
    ).toBe(400);
  });
});
