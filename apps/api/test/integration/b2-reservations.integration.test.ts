import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadConfig } from '../../src/config/app-config.js';
import { createRequestContext } from '../../src/kernel/context/context-factory.js';
import { runWithContext } from '../../src/kernel/context/context-store.js';
import { uuidv7 } from '../../src/kernel/ids.js';
import { requestFingerprint } from '../../src/kernel/public.js';
import { PrincipalGrants, runWithGrants } from '../../src/modules/iam/public/index.js';
import type { HoldService } from '../../src/modules/inventory/public/index.js';
import { ReservationService } from '../../src/modules/reservation/public/index.js';
import { PlatformServices } from '../../src/platform/platform-services.js';
import { WorkerRuntime } from '../../src/platform/worker/worker-runtime.js';
import { call, provisionTenant, startHarness, type Harness } from '../support/http-harness.js';

/**
 * B2 Reservations Engine (SPEC_B2; module map §6.1) against real PostgreSQL: the whole lifecycle
 * over HTTP, the invariants under concurrency, and recovery from interrupted processes.
 */
const urls = inject('hosDb');
let h: Harness;
let services: PlatformServices;
let admin: pg.Pool;
const P = uuidv7();
let orgA: string;
let orgB: string;
let adminA: string;
let adminB: string;
let guestId: string;
let std: string; // 3 rooms
let one: string; // 1 room
let plan: string;
let rooms: Record<string, string> = {};
const base = () => `/v1/organizations/${orgA}/properties/${P}`;
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

interface Reservation {
  id: string;
  status: string;
  version: number;
  hold_id?: string;
  total_amount: string;
  confirmation_code: string;
  assigned_room_id: string | null;
  failure_reason: string | null;
  guest_id: string;
  code?: string;
}

const book = (body: Record<string, unknown>, key = uuidv7(), token = adminA) =>
  call<Reservation>(h, 'POST', `${base()}/reservations`, {
    token,
    idempotencyKey: key,
    body: {
      guest_id: guestId,
      room_type_id: std,
      rate_plan_id: plan,
      adults: 2,
      source: 'phone',
      ...body,
    },
  });
const act = (id: string, action: string, version: number, body?: unknown) =>
  call<Reservation>(h, 'POST', `${base()}/reservations/${id}/${action}`, {
    token: adminA,
    headers: { 'if-match': `"${version}"` },
    ...(body !== undefined ? { body } : {}),
  });
async function held(roomTypeId: string, date: string): Promise<number> {
  const r = await admin.query<{ held: number }>(
    'SELECT held FROM app.inv_allocation WHERE room_type_id = $1 AND stay_date = $2',
    [roomTypeId, date],
  );
  return r.rows[0]?.held ?? 0;
}
function worker(): WorkerRuntime {
  return new WorkerRuntime(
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
}
async function withWorker<T>(work: (w: WorkerRuntime) => Promise<T>): Promise<T> {
  const w = worker();
  try {
    return await work(w);
  } finally {
    await w.stop();
  }
}

/** Runs worker passes until the outbox and every queue are empty (bounded). */
async function drainEvents(): Promise<void> {
  await withWorker(async (w) => {
    for (let i = 0; i < 30; i += 1) {
      const pass = await w.tick();
      if (pass.relayed === 0 && pass.handled === 0) return;
    }
  });
}

/** A reservation service whose B1 calls can be made to fail, as a crash between steps would. */
function serviceWith(holds: Partial<HoldService>): ReservationService {
  const real = services.holds;
  const proxy = new Proxy(real, {
    get: (target, prop, receiver): unknown =>
      (holds as Record<PropertyKey, unknown>)[prop] ??
      (Reflect.get(target, prop, receiver) as unknown),
  });
  return new ReservationService(
    services.tenantDb,
    services.inventory,
    proxy,
    services.guests,
    services.configuration,
  );
}
function asStaff<T>(work: () => Promise<T>): Promise<T> {
  const actor = uuidv7();
  const context = createRequestContext({
    entryPoint: 'api',
    actor: { id: actor, realm: 'hotel_employee', kind: 'user' },
    organizationId: orgA,
    properties: { kind: 'all_in_organization' },
    requestId: uuidv7(),
  });
  const grants = new PrincipalGrants(
    orgA,
    actor,
    [
      {
        permissions: new Set([
          'reservation:read',
          'reservation:create',
          'reservation:modify',
          'reservation:cancel',
          'reservation:stay:manage',
        ]),
        propertyId: null,
        departmentId: null,
      },
    ],
    { kind: 'machine' },
  );
  return runWithContext(context, () => runWithGrants(grants, work));
}
const request = (body: unknown) => ({
  operation: 'POST /test',
  key: uuidv7(),
  fingerprint: requestFingerprint({
    method: 'POST',
    routeTemplate: '/test',
    pathParams: {},
    query: {},
    body,
    ifMatch: null,
  }),
});

beforeAll(async () => {
  h = await startHarness(urls);
  services = h.app.get(PlatformServices);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(h, [P], 'res-admin-a'));
  ({ organizationId: orgB, adminToken: adminB } = await provisionTenant(
    h,
    [uuidv7()],
    'res-admin-b',
  ));
  const make = async (code: string, n: number) => {
    const t = await call<{ id: string }>(h, 'POST', `${base()}/room-types`, {
      token: adminA,
      body: { code, name: code, max_occupancy: 3 },
    });
    for (let i = 1; i <= n; i += 1) {
      const room = await call<{ id: string }>(h, 'POST', `${base()}/rooms`, {
        token: adminA,
        body: { room_type_id: t.body.id, number: `${code}${i}` },
      });
      rooms[`${code}${i}`] = room.body.id;
    }
    return t.body.id;
  };
  rooms = {};
  std = await make('STD', 3);
  one = await make('ONE', 1);
  plan = (
    await call<{ id: string }>(h, 'POST', `${base()}/rate-plans`, {
      token: adminA,
      body: { code: 'BAR', name: 'Best available', currency: 'INR' },
    })
  ).body.id;
  for (const type of [std, one])
    await call(h, 'PUT', `${base()}/rates`, {
      token: adminA,
      body: {
        rate_plan_id: plan,
        room_type_id: type,
        from: day(-10),
        to: day(120),
        amount: '5000',
      },
    });
  guestId = (
    await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/guests`, {
      token: adminA,
      body: { given_name: 'Asha', family_name: 'Menon', email: 'asha.res@example.com' },
    })
  ).body.id;
});
afterAll(async () => {
  await admin.end();
  await h.close();
});

describe('The reservation lifecycle over HTTP', () => {
  it('availability → confirmed reservation → room → check-in → check-out, audited, with stay history', async () => {
    const created = await book({ arrival: day(0), departure: day(2) });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: 'confirmed', total_amount: '10000.0000' });
    expect(created.body.confirmation_code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    const id = created.body.id;
    const assigned = await act(id, 'room-assignment', created.body.version, {
      room_id: rooms.STD1,
    });
    expect(assigned.status).toBe(200);
    const inHouse = await act(id, 'check-in', assigned.body.version);
    expect(inHouse.body.status).toBe('in_house');
    const desk = await call<{ in_house: { id: string }[]; arrivals: { id: string }[] }>(
      h,
      'GET',
      `${base()}/front-desk`,
      { token: adminA },
    );
    expect(desk.body.in_house.map((r) => r.id)).toContain(id);
    expect(desk.body.arrivals.map((r) => r.id)).toContain(id);
    const out = await act(id, 'check-out', inHouse.body.version);
    expect(out.body.status).toBe('checked_out');
    const audit = await admin.query<{ action: string }>(
      'SELECT action FROM audit.audit_record WHERE entity_id = $1 ORDER BY sequence',
      [id],
    );
    expect(audit.rows.map((r) => r.action)).toEqual([
      'reservation.created',
      'reservation.hold_placed',
      'reservation.confirmed',
      'reservation.room_assigned',
      'reservation.checked_in',
      'reservation.checked_out',
    ]);
    await drainEvents();
    const stays = await call<{ data: { reservation_id: string; status: string }[] }>(
      h,
      'GET',
      `/v1/organizations/${orgA}/guests/${guestId}/stays`,
      { token: adminA },
    );
    expect(stays.body.data.find((s) => s.reservation_id === id)?.status).toBe('checked_out');
  });

  it('creation is idempotent by key; the same key for a different request is refused', async () => {
    const key = uuidv7();
    const first = await book({ arrival: day(30), departure: day(31) }, key);
    const replay = await book({ arrival: day(30), departure: day(31) }, key);
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(await held(std, day(30))).toBe(1);
    const reused = await book({ arrival: day(40), departure: day(41) }, key);
    expect(reused.status).toBe(422);
  });

  it('refuses another organization, and a guest of another organization', async () => {
    const r = await book({ arrival: day(32), departure: day(33) });
    expect(
      (await call(h, 'GET', `${base()}/reservations/${r.body.id}`, { token: adminB })).status,
    ).toBe(404);
    const foreignGuest = (
      await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgB}/guests`, {
        token: adminB,
        body: { given_name: 'Other', family_name: 'Org' },
      })
    ).body.id;
    expect(
      (await book({ arrival: day(34), departure: day(35), guest_id: foreignGuest })).status,
    ).toBe(400);
  });
});

describe('Invariants under concurrency', () => {
  it('last room: of 8 concurrent bookings for one room, exactly one is confirmed', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        book({ room_type_id: one, arrival: day(50), departure: day(52), adults: 1 }),
      ),
    );
    const statuses = results.map((r) => r.body.status);
    expect(statuses.filter((s) => s === 'confirmed')).toHaveLength(1);
    expect(statuses.filter((s) => s === 'failed')).toHaveLength(7);
    expect(await held(one, day(50))).toBe(1);
    await withWorker((w) => w.runReservationReconciliation().then((n) => expect(n).toBe(0)));
  });

  it('concurrent cancellations: one wins and inventory is returned exactly once', async () => {
    const r = await book({ room_type_id: one, arrival: day(60), departure: day(61), adults: 1 });
    expect(await held(one, day(60))).toBe(1);
    const results = await Promise.all(
      Array.from({ length: 5 }, () => act(r.body.id, 'cancel', r.body.version)),
    );
    expect(results.filter((x) => x.status === 200)).toHaveLength(1);
    expect(results.filter((x) => x.status === 409)).toHaveLength(4);
    expect(await held(one, day(60))).toBe(0);
    // The room can be sold again.
    expect(
      (await book({ room_type_id: one, arrival: day(60), departure: day(61), adults: 1 })).body
        .status,
    ).toBe('confirmed');
  });

  it('concurrent modifications: one wins, the loser gives its new inventory back', async () => {
    const r = await book({ arrival: day(70), departure: day(71) });
    const [a, b] = await Promise.all([
      call<Reservation>(h, 'PATCH', `${base()}/reservations/${r.body.id}`, {
        token: adminA,
        body: { arrival: day(72), departure: day(73) },
        headers: { 'if-match': `"${r.body.version}"` },
      }),
      call<Reservation>(h, 'PATCH', `${base()}/reservations/${r.body.id}`, {
        token: adminA,
        body: { arrival: day(74), departure: day(75) },
        headers: { 'if-match': `"${r.body.version}"` },
      }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? day(72) : day(74);
    const loser = a.status === 200 ? day(74) : day(72);
    expect(await held(std, winner)).toBe(1);
    expect(await held(std, loser)).toBe(0);
    expect(await held(std, day(70))).toBe(0);
    expect(await asStaff(() => services.holds.reconcile(P, day(0)))).toEqual([]);
  });

  it('concurrent room assignments of one room to overlapping stays: exactly one succeeds', async () => {
    const x = await book({ arrival: day(80), departure: day(83) });
    const y = await book({ arrival: day(82), departure: day(84) });
    const [ax, ay] = await Promise.all([
      act(x.body.id, 'room-assignment', x.body.version, { room_id: rooms.STD2 }),
      act(y.body.id, 'room-assignment', y.body.version, { room_id: rooms.STD2 }),
    ]);
    expect([ax.status, ay.status].sort()).toEqual([200, 409]);
    const loser = ax.status === 409 ? ax : ay;
    const loserId = ax.status === 409 ? x.body.id : y.body.id;
    const free = await call<{ data: { id: string; number: string }[] }>(
      h,
      'GET',
      `${base()}/reservations/${loserId}/available-rooms`,
      { token: adminA },
    );
    expect(free.body.data.map((r) => r.id)).not.toContain(rooms.STD2);
    expect(free.body.data.length).toBeGreaterThan(0);
    expect(loser.body.code).toBe('reservation.room_unavailable');
    const wrongType = await act(
      y.body.id,
      'room-assignment',
      ay.status === 200 ? ay.body.version : y.body.version,
      { room_id: rooms.ONE1 },
    );
    expect(wrongType.status).toBe(409);
  });

  it('no-show returns inventory; check-in before arrival is refused', async () => {
    const past = await book({
      arrival: day(-2),
      departure: day(1),
      backdated_reason: 'Test: late entry of a stay that began earlier',
    });
    expect(past.body.status).toBe('confirmed');
    const noShow = await act(past.body.id, 'no-show', past.body.version);
    expect(noShow.body.status).toBe('no_show');
    expect(await held(std, day(-2))).toBe(0);
    const future = await book({ arrival: day(90), departure: day(91) });
    const assigned = await act(future.body.id, 'room-assignment', future.body.version, {
      room_id: rooms.STD3,
    });
    expect((await act(future.body.id, 'check-in', assigned.body.version)).status).toBe(409);
  });
});

describe('Recovery from interrupted processes', () => {
  it('a crash after the hold is placed: the recovery job confirms; never confirmed without a committed hold', async () => {
    const crashing = serviceWith({
      commit: () => Promise.reject(new Error('process crashed')),
    });
    const input = {
      guest_id: guestId,
      room_type_id: std,
      rate_plan_id: plan,
      arrival: day(100),
      departure: day(101),
      adults: 1,
      children: 0,
      source: 'phone' as const,
      notes: null,
    };
    await expect(asStaff(() => crashing.create(P, input, request(input)))).rejects.toThrow(
      'process crashed',
    );
    const pending = await admin.query<{ id: string; status: string; hold_id: string }>(
      "SELECT id, status, hold_id FROM app.res_reservation WHERE arrival = $1 AND status = 'pending'",
      [day(100)],
    );
    expect(pending.rows).toHaveLength(1);
    const hold = await admin.query<{ status: string }>(
      'SELECT status FROM app.inv_hold WHERE id = $1',
      [pending.rows[0]?.hold_id],
    );
    expect(hold.rows[0]?.status).toBe('held'); // pending, not confirmed: the hold is not committed
    await withWorker((w) => w.runReservationRecovery(100, 0));
    const after = await admin.query<{ status: string }>(
      'SELECT status FROM app.res_reservation WHERE id = $1',
      [pending.rows[0]?.id],
    );
    expect(after.rows[0]?.status).toBe('confirmed');
    const committed = await admin.query<{ status: string }>(
      'SELECT status FROM app.inv_hold WHERE id = $1',
      [pending.rows[0]?.hold_id],
    );
    expect(committed.rows[0]?.status).toBe('committed');
  });

  it('a hold that expires before confirmation is replaced once; inventory is not double-counted', async () => {
    let first = true;
    const once = serviceWith({
      commit: async (propertyId: string, holdId: string) => {
        if (first) {
          first = false;
          await admin.query(
            "UPDATE app.inv_hold SET expires_at = now() - interval '1 second' WHERE id = $1",
            [holdId],
          );
        }
        return services.holds.commit(propertyId, holdId);
      },
    });
    const input = {
      guest_id: guestId,
      room_type_id: one,
      rate_plan_id: plan,
      arrival: day(110),
      departure: day(111),
      adults: 1,
      children: 0,
      source: 'phone' as const,
      notes: null,
    };
    const result = await asStaff(() => once.create(P, input, request(input)));
    expect((result.body as { status: string }).status).toBe('confirmed');
    expect(await held(one, day(110))).toBe(1);
    const holds = await admin.query<{ status: string }>(
      'SELECT status FROM app.inv_hold WHERE reservation_ref = $1 ORDER BY created_at',
      [(result.body as { id: string }).id],
    );
    expect(holds.rows.map((r) => r.status)).toEqual(['expired', 'committed']);
  });

  it('a crash while giving inventory back after a cancellation: the recovery job finishes it', async () => {
    const r = await book({ room_type_id: one, arrival: day(115), departure: day(116), adults: 1 });
    const crashing = serviceWith({
      returnHold: () => Promise.reject(new Error('process crashed')),
    });
    await expect(asStaff(() => crashing.cancel(P, r.body.id, r.body.version))).rejects.toThrow(
      'process crashed',
    );
    const state = await admin.query<{ status: string; hold_cleanup: string | null }>(
      'SELECT status, hold_cleanup FROM app.res_reservation WHERE id = $1',
      [r.body.id],
    );
    expect(state.rows[0]).toEqual({ status: 'cancelled', hold_cleanup: 'return' });
    expect(await held(one, day(115))).toBe(1); // not yet given back, but recorded as owed
    await withWorker((w) => w.runReservationRecovery(100, 0));
    expect(await held(one, day(115))).toBe(0);
    const cleared = await admin.query<{ hold_cleanup: string | null }>(
      'SELECT hold_cleanup FROM app.res_reservation WHERE id = $1',
      [r.body.id],
    );
    expect(cleared.rows[0]?.hold_cleanup).toBeNull();
    await withWorker((w) => w.runHoldExpiry());
    expect(await held(one, day(115))).toBe(0); // given back exactly once
  });

  it('a room with a current or future stay assigned cannot leave the inventory or change type; once the stay is over it can', async () => {
    // A room of its own, so that stays made by other tests do not count.
    const mine = await call<{ id: string }>(h, 'POST', `${base()}/rooms`, {
      token: adminA,
      body: { room_type_id: std, number: `Z${Date.now() % 100000}` },
    });
    expect(mine.status).toBe(201);
    const stay = await book({ arrival: day(3), departure: day(5) });
    const assigned = await act(stay.body.id, 'room-assignment', stay.body.version, {
      room_id: mine.body.id,
    });
    expect(assigned.status).toBe(200);
    const room = (
      await call<{ id: string; version: number }>(h, 'GET', `${base()}/rooms?room_type_id=${std}`, {
        token: adminA,
      })
    ).body as unknown as { data: { id: string; version: number }[] };
    const target = room.data.find((r) => r.id === mine.body.id);
    expect(target).toBeDefined();
    const patch = (
      body: Record<string, unknown>,
      version = target?.version ?? 1,
      tokenValue = adminA,
    ) =>
      call<{ code?: string }>(h, 'PATCH', `${base()}/rooms/${mine.body.id}`, {
        token: tokenValue,
        body,
        headers: { 'if-match': `"${version}"` },
      });
    const refused = await patch({ status: 'inactive' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('inventory.room_in_use');
    const retype = await patch({ room_type_id: one });
    expect(retype.status).toBe(409);
    expect(retype.body.code).toBe('inventory.room_in_use');
    // Changing the floor is harmless.
    expect((await patch({ floor: '9' })).status).toBe(200);
    // After the stay is cancelled the room can be taken out of the inventory.
    const cancelled = await act(stay.body.id, 'cancel', assigned.body.version);
    expect(cancelled.status).toBe(200);
    const fresh = (
      await call<{ data: { id: string; version: number }[] }>(
        h,
        'GET',
        `${base()}/rooms?room_type_id=${std}`,
        { token: adminA },
      )
    ).body.data.find((r) => r.id === mine.body.id);
    const last = await patch({ status: 'inactive' }, fresh?.version);
    expect([last.status, last.body.code]).toEqual([200, undefined]);
  });

  it('reservations follow a guest merge', async () => {
    const dup = (
      await call<{ id: string; version: number }>(h, 'POST', `/v1/organizations/${orgA}/guests`, {
        token: adminA,
        body: { given_name: 'Asha', family_name: 'M', email: 'asha.res@example.com' },
      })
    ).body;
    const r = await book({ guest_id: dup.id, arrival: day(118), departure: day(119) });
    const survivor = await call<{ version: number }>(
      h,
      'GET',
      `/v1/organizations/${orgA}/guests/${guestId}`,
      { token: adminA },
    );
    const merged = await call(h, 'POST', `/v1/organizations/${orgA}/guests/${guestId}/merge`, {
      token: adminA,
      body: { merged_guest_id: dup.id, merged_version: dup.version, reason: 'duplicate' },
      headers: { 'if-match': `"${survivor.body.version}"` },
    });
    expect(merged.status).toBe(200);
    await drainEvents();
    const after = await call<Reservation>(h, 'GET', `${base()}/reservations/${r.body.id}`, {
      token: adminA,
    });
    expect(after.body.guest_id).toBe(guestId);
  });
});
