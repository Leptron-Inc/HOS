import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadConfig } from '../../src/config/app-config.js';
import { createRequestContext } from '../../src/kernel/context/context-factory.js';
import { runWithContext } from '../../src/kernel/context/context-store.js';
import { uuidv7 } from '../../src/kernel/ids.js';
import { PrincipalGrants, runWithGrants } from '../../src/modules/iam/public/index.js';
import { HoldIdReuseError, type HoldService } from '../../src/modules/inventory/public/index.js';
import { PlatformServices } from '../../src/platform/platform-services.js';
import { WorkerRuntime } from '../../src/platform/worker/worker-runtime.js';
import { call, provisionTenant, startHarness, type Harness } from '../support/http-harness.js';

/**
 * B1 Inventory & Rate Engine (SPEC_B1): HTTP surface, availability, and the §6.1 hold state
 * machine under concurrency, against real PostgreSQL with row-level security.
 */
const urls = inject('hosDb');
let h: Harness;
let holds: HoldService;
let admin: pg.Pool;
const A1 = uuidv7();
const A2 = uuidv7();
const B1 = uuidv7();
let orgA: string;
let orgB: string;
let adminA: string;
let adminB: string;
const base = (o: string, p: string) => `/v1/organizations/${o}/properties/${p}`;
const ARRIVAL = '2027-03-10';

/** Runs B1's internal hold interface as a calling module would, inside a tenant context. */
function asCaller<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
  const actor = uuidv7();
  const context = createRequestContext({
    entryPoint: 'api',
    actor: { id: actor, realm: 'machine', kind: 'service_identity' },
    organizationId,
    properties: { kind: 'all_in_organization' },
    requestId: uuidv7(),
  });
  return runWithContext(context, () =>
    runWithGrants(new PrincipalGrants(organizationId, actor, [], { kind: 'machine' }), work),
  );
}

async function roomType(
  o: string,
  p: string,
  token: string,
  code: string,
  rooms: number,
): Promise<string> {
  const type = await call<{ id: string }>(h, 'POST', `${base(o, p)}/room-types`, {
    token,
    body: { code, name: `Type ${code}`, max_occupancy: 2 },
  });
  expect(type.status).toBe(201);
  for (let i = 1; i <= rooms; i += 1) {
    const room = await call(h, 'POST', `${base(o, p)}/rooms`, {
      token,
      body: { room_type_id: type.body.id, number: `${code}${i}` },
    });
    expect(room.status).toBe(201);
  }
  return type.body.id;
}

async function heldOn(roomTypeId: string, date: string): Promise<number> {
  const r = await admin.query<{ held: number }>(
    'SELECT held FROM app.inv_allocation WHERE room_type_id = $1 AND stay_date = $2',
    [roomTypeId, date],
  );
  return r.rows[0]?.held ?? 0;
}

const hold = (
  roomTypeId: string,
  overrides: Partial<Parameters<HoldService['place']>[0]> = {},
) => ({
  holdId: uuidv7(),
  reservationRef: uuidv7(),
  propertyId: A1,
  roomTypeId,
  arrival: ARRIVAL,
  departure: '2027-03-12',
  quantity: 1,
  ...overrides,
});

beforeAll(async () => {
  h = await startHarness(urls);
  holds = h.app.get(PlatformServices).holds;
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(
    h,
    [A1, A2],
    'inv-admin-a',
  ));
  ({ organizationId: orgB, adminToken: adminB } = await provisionTenant(h, [B1], 'inv-admin-b'));
});
afterAll(async () => {
  await admin.end();
  await h.close();
});

describe('Room types, rooms, rates, restrictions and availability (HTTP)', () => {
  it('creates a room type idempotently and refuses a duplicate code', async () => {
    const key = uuidv7();
    const body = { code: 'DLX', name: 'Deluxe', max_occupancy: 2 };
    const first = await call<{ id: string }>(h, 'POST', `${base(orgA, A1)}/room-types`, {
      token: adminA,
      body,
      idempotencyKey: key,
    });
    const replay = await call<{ id: string }>(h, 'POST', `${base(orgA, A1)}/room-types`, {
      token: adminA,
      body,
      idempotencyKey: key,
    });
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    const duplicate = await call<{ code: string }>(h, 'POST', `${base(orgA, A1)}/room-types`, {
      token: adminA,
      body,
    });
    expect(duplicate.status).toBe(409);
    const reused = await call(h, 'POST', `${base(orgA, A1)}/room-types`, {
      token: adminA,
      body: { ...body, code: 'DLY' },
      idempotencyKey: key,
    });
    expect(reused.status).toBe(422);
  });

  it('prices a stay from nightly rates and applies restrictions', async () => {
    const type = await roomType(orgA, A1, adminA, 'STD', 2);
    const plan = await call<{ id: string }>(h, 'POST', `${base(orgA, A1)}/rate-plans`, {
      token: adminA,
      body: { code: 'BAR', name: 'Best available', currency: 'INR' },
    });
    expect(plan.status).toBe(201);
    const rates = await call(h, 'PUT', `${base(orgA, A1)}/rates`, {
      token: adminA,
      body: {
        rate_plan_id: plan.body.id,
        room_type_id: type,
        from: '2027-01-01',
        to: '2027-01-03',
        amount: '4500.5',
      },
    });
    expect(rates.status).toBe(200);
    const availability = async (arrival: string, departure: string) =>
      (
        await call<{
          data: {
            bookable: boolean;
            total_amount: string | null;
            reasons: string[];
            nights: { available: number }[];
          }[];
        }>(
          h,
          'GET',
          `${base(orgA, A1)}/availability?arrival=${arrival}&departure=${departure}&room_type_id=${type}&rate_plan_id=${plan.body.id}`,
          { token: adminA },
        )
      ).body.data[0];
    const twoNights = await availability('2027-01-01', '2027-01-03');
    expect(twoNights).toMatchObject({ bookable: true, total_amount: '9001.0000', reasons: [] });
    expect(twoNights?.nights.map((n) => n.available)).toEqual([2, 2]);
    // An unpriced night makes the stay unbookable on that plan.
    expect((await availability('2027-01-02', '2027-01-04'))?.reasons).toContain('rate_missing');
    await call(h, 'PUT', `${base(orgA, A1)}/restrictions`, {
      token: adminA,
      body: {
        rate_plan_id: plan.body.id,
        room_type_id: type,
        from: '2027-01-01',
        to: '2027-01-02',
        min_stay: 3,
        closed_to_arrival: true,
      },
    });
    const restricted = await availability('2027-01-01', '2027-01-03');
    expect(restricted?.bookable).toBe(false);
    expect(restricted?.reasons).toEqual(expect.arrayContaining(['min_stay', 'closed_to_arrival']));
    const invalid = await call(
      h,
      'GET',
      `${base(orgA, A1)}/availability?arrival=2027-01-03&departure=2027-01-01`,
      { token: adminA },
    );
    expect(invalid.status).toBe(400);
  });

  it('sets weekday and weekend rates and restrictions in one request (weekdays filter)', async () => {
    const type = await roomType(orgA, A1, adminA, 'WKD', 2);
    const plan = await call<{ id: string }>(h, 'POST', `${base(orgA, A1)}/rate-plans`, {
      token: adminA,
      body: { code: 'WKP', name: 'Weekday plan', currency: 'INR' },
    });
    const put = (path: string, body: Record<string, unknown>) =>
      call<{ nights?: number }>(h, 'PUT', `${base(orgA, A1)}/${path}`, {
        token: adminA,
        body: { rate_plan_id: plan.body.id, room_type_id: type, ...body },
      });
    // 2027-01-04 is a Monday: the period Mon 4 to Sun 10 January has 7 nights.
    const all = await put('rates', { from: '2027-01-04', to: '2027-01-11', amount: '5000' });
    expect(all.body.nights).toBe(7);
    // Fridays and Saturdays (5 and 6) cost more.
    const weekend = await put('rates', {
      from: '2027-01-04',
      to: '2027-01-11',
      amount: '8000',
      weekdays: [5, 6],
    });
    expect(weekend.status).toBe(200);
    expect(weekend.body.nights).toBe(2);
    const nights = (
      await call<{ data: { nights: { date: string; rate: string | null }[] }[] }>(
        h,
        'GET',
        `${base(orgA, A1)}/availability?arrival=2027-01-04&departure=2027-01-11&room_type_id=${type}&rate_plan_id=${plan.body.id}`,
        { token: adminA },
      )
    ).body.data[0]?.nights;
    expect(nights?.map((n) => [n.date, Number(n.rate)])).toEqual([
      ['2027-01-04', 5000],
      ['2027-01-05', 5000],
      ['2027-01-06', 5000],
      ['2027-01-07', 5000],
      ['2027-01-08', 8000], // Friday
      ['2027-01-09', 8000], // Saturday
      ['2027-01-10', 5000],
    ]);
    // Restrictions take the same filter: a two-night minimum on Saturdays only.
    const min = await put('restrictions', {
      from: '2027-01-04',
      to: '2027-01-11',
      min_stay: 2,
      weekdays: [6],
    });
    expect(min.body.nights).toBe(1);
    // A period with no night on the chosen days, or an invalid weekday, is refused.
    expect(
      (await put('rates', { from: '2027-01-04', to: '2027-01-06', amount: '1', weekdays: [6] }))
        .status,
    ).toBe(400);
    expect(
      (await put('rates', { from: '2027-01-04', to: '2027-01-11', amount: '1', weekdays: [7] }))
        .status,
    ).toBe(400);
  });

  it('refuses another organization, and a room type from another property', async () => {
    const type = await roomType(orgA, A1, adminA, 'XTN', 1);
    expect((await call(h, 'GET', `${base(orgA, A1)}/room-types`, { token: adminB })).status).toBe(
      404,
    );
    expect((await call(h, 'GET', `${base(orgB, A1)}/room-types`, { token: adminB })).status).toBe(
      404,
    );
    const foreign = await call(h, 'POST', `${base(orgA, A2)}/rooms`, {
      token: adminA,
      body: { room_type_id: type, number: '999' },
    });
    expect(foreign.status).toBe(400);
    // Row-level security: organization B's admin listing its own property never sees A's rows.
    const own = await call<{ data: unknown[] }>(h, 'GET', `${base(orgB, B1)}/room-types`, {
      token: adminB,
    });
    expect(own.status).toBe(200);
    expect(own.body.data).toEqual([]);
  });

  it('never sets a sellable total below the rooms already held', async () => {
    const type = await roomType(orgA, A1, adminA, 'TOT', 2);
    const placed = await asCaller(orgA, () => holds.place(hold(type, { quantity: 2 })));
    expect(placed.ok).toBe(true);
    const below = await call<{ code: string }>(h, 'PUT', `${base(orgA, A1)}/inventory`, {
      token: adminA,
      body: { room_type_id: type, from: ARRIVAL, to: '2027-03-11', total: 1 },
    });
    expect(below.status).toBe(409);
    const above = await call(h, 'PUT', `${base(orgA, A1)}/inventory`, {
      token: adminA,
      body: { room_type_id: type, from: ARRIVAL, to: '2027-03-11', total: 3 },
    });
    expect(above.status).toBe(200);
  });
});

describe('Holds: the §6.1 state machine under concurrency', () => {
  it('last room: of 12 concurrent holds for one room, exactly one succeeds', async () => {
    const type = await roomType(orgA, A1, adminA, 'LST', 1);
    const results = await Promise.all(
      Array.from({ length: 12 }, () => asCaller(orgA, () => holds.place(hold(type)))),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === 'no_availability')).toHaveLength(11);
    expect(await heldOn(type, ARRIVAL)).toBe(1);
    expect(await heldOn(type, '2027-03-11')).toBe(1);
  });

  it('commit versus expiry: exactly one wins and inventory is given back exactly once', async () => {
    const type = await roomType(orgA, A1, adminA, 'RCE', 1);
    for (let round = 0; round < 5; round += 1) {
      const placed = await asCaller(orgA, () => holds.place(hold(type)));
      if (!placed.ok) throw new Error('hold not placed');
      await admin.query(
        "UPDATE app.inv_hold SET expires_at = now() - interval '1 second' WHERE id = $1",
        [placed.hold.id],
      );
      const outcomes = await Promise.all([
        asCaller(orgA, () => holds.commit(A1, placed.hold.id)),
        asCaller(orgA, () => holds.expire(placed.hold.id)),
        asCaller(orgA, () => holds.commit(A1, placed.hold.id)),
        asCaller(orgA, () => holds.expire(placed.hold.id)),
      ]);
      const commits = [outcomes[0], outcomes[2]] as { ok: boolean; status?: string }[];
      // A commit after expires_at never succeeds, even when it runs before the expiry job.
      expect(commits.every((c) => !c.ok && c.status === 'expired')).toBe(true);
      const final = await asCaller(orgA, () => holds.get(A1, placed.hold.id));
      expect(final?.status).toBe('expired');
      expect(await heldOn(type, ARRIVAL)).toBe(0);
    }
    // And an unexpired hold: commit and release race, exactly one transition happens.
    const placed = await asCaller(orgA, () => holds.place(hold(type)));
    if (!placed.ok) throw new Error('hold not placed');
    const [commit, release] = await Promise.all([
      asCaller(orgA, () => holds.commit(A1, placed.hold.id)),
      asCaller(orgA, () => holds.release(A1, placed.hold.id)),
    ]);
    expect([commit.ok, release.ok].filter(Boolean)).toHaveLength(1);
    expect(await heldOn(type, ARRIVAL)).toBe(commit.ok ? 1 : 0);
  });

  it('is idempotent by hold ID and refuses a reused ID with different parameters', async () => {
    const type = await roomType(orgA, A1, adminA, 'IDM', 3);
    const request = hold(type);
    const [a, b] = await Promise.all([
      asCaller(orgA, () => holds.place(request)),
      asCaller(orgA, () => holds.place(request)),
    ]).catch(async () => [
      // A concurrent duplicate may lose the insert race; the retry returns the same hold.
      await asCaller(orgA, () => holds.place(request)),
      await asCaller(orgA, () => holds.place(request)),
    ]);
    expect(a?.ok && b?.ok).toBe(true);
    expect(await heldOn(type, ARRIVAL)).toBe(1);
    await expect(
      asCaller(orgA, () => holds.place({ ...request, quantity: 2 })),
    ).rejects.toBeInstanceOf(HoldIdReuseError);
    expect((await asCaller(orgA, () => holds.commit(A1, request.holdId))).ok).toBe(true);
    expect((await asCaller(orgA, () => holds.commit(A1, request.holdId))).ok).toBe(true);
    expect((await asCaller(orgA, () => holds.release(A1, request.holdId))).ok).toBe(false);
    expect((await asCaller(orgA, () => holds.returnHold(A1, request.holdId))).ok).toBe(true);
    expect((await asCaller(orgA, () => holds.returnHold(A1, request.holdId))).ok).toBe(true);
    const late = await asCaller(orgA, () => holds.commit(A1, request.holdId));
    expect(late).toMatchObject({ ok: false, reason: 'hold_not_active', status: 'returned' });
    expect(await heldOn(type, ARRIVAL)).toBe(0);
  });

  it('a hold that cannot be placed for every night changes nothing (no partial reduction)', async () => {
    const type = await roomType(orgA, A1, adminA, 'PRT', 1);
    const second = await asCaller(orgA, () =>
      holds.place(hold(type, { arrival: '2027-03-11', departure: '2027-03-12' })),
    );
    expect(second.ok).toBe(true);
    const spanning = await asCaller(orgA, () => holds.place(hold(type)));
    expect(spanning).toEqual({ ok: false, reason: 'no_availability' });
    expect(await heldOn(type, ARRIVAL)).toBe(0);
    expect(await heldOn(type, '2027-03-11')).toBe(1);
  });

  it('holds of another organization are invisible and cannot be changed', async () => {
    const type = await roomType(orgA, A1, adminA, 'ISO', 1);
    const placed = await asCaller(orgA, () => holds.place(hold(type)));
    if (!placed.ok) throw new Error('hold not placed');
    expect(await asCaller(orgB, () => holds.get(A1, placed.hold.id))).toBeNull();
    expect(await asCaller(orgB, () => holds.commit(A1, placed.hold.id))).toMatchObject({
      ok: false,
      reason: 'hold_not_found',
    });
    expect(await asCaller(orgB, () => holds.release(A1, placed.hold.id))).toMatchObject({
      ok: false,
      reason: 'hold_not_found',
    });
    // Organization B cannot place a hold on organization A's room type either.
    expect(await asCaller(orgB, () => holds.place(hold(type)))).toEqual({
      ok: false,
      reason: 'room_type_inactive',
    });
    expect(await heldOn(type, ARRIVAL)).toBe(1);
  });

  it('inventory is consistent after cancellation and release; reconciliation detects tampering', async () => {
    const type = await roomType(orgA, A1, adminA, 'CNS', 3);
    const one = await asCaller(orgA, () => holds.place(hold(type)));
    const two = await asCaller(orgA, () => holds.place(hold(type, { quantity: 2 })));
    if (!one.ok || !two.ok) throw new Error('holds not placed');
    expect(await heldOn(type, ARRIVAL)).toBe(3);
    await asCaller(orgA, () => holds.commit(A1, one.hold.id));
    expect(await asCaller(orgA, () => holds.reconcile(A1, ARRIVAL))).toEqual([]);
    await asCaller(orgA, () => holds.returnHold(A1, one.hold.id)); // confirmed reservation cancelled
    await asCaller(orgA, () => holds.release(A1, two.hold.id)); // pending reservation failed
    expect(await heldOn(type, ARRIVAL)).toBe(0);
    expect(await heldOn(type, '2027-03-11')).toBe(0);
    expect(await asCaller(orgA, () => holds.reconcile(A1, ARRIVAL))).toEqual([]);
    await admin.query(
      'UPDATE app.inv_allocation SET held = held + 1 WHERE room_type_id = $1 AND stay_date = $2',
      [type, ARRIVAL],
    );
    expect(await asCaller(orgA, () => holds.reconcile(A1, ARRIVAL))).toEqual([
      { room_type_id: type, stay_date: ARRIVAL, recorded_held: 1, holds_total: 0 },
    ]);
    await admin.query(
      'UPDATE app.inv_allocation SET held = held - 1 WHERE room_type_id = $1 AND stay_date = $2',
      [type, ARRIVAL],
    );
  });

  it('recovery: holds abandoned by a crashed caller expire through the worker job and give rooms back', async () => {
    const type = await roomType(orgA, A1, adminA, 'JOB', 1);
    const abandoned = await asCaller(orgA, () => holds.place(hold(type)));
    if (!abandoned.ok) throw new Error('hold not placed');
    await admin.query(
      "UPDATE app.inv_hold SET expires_at = now() - interval '1 minute' WHERE id = $1",
      [abandoned.hold.id],
    );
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
      expect(await worker.runHoldExpiry()).toBeGreaterThanOrEqual(1);
      expect(await worker.runInventoryReconciliation()).toBe(0);
    } finally {
      await worker.stop();
    }
    expect((await asCaller(orgA, () => holds.get(A1, abandoned.hold.id)))?.status).toBe('expired');
    expect(await heldOn(type, ARRIVAL)).toBe(0);
    // Every transition is audited, with the hold's version.
    const audit = await admin.query<{ action: string; entity_version: number }>(
      'SELECT action, entity_version::int AS entity_version FROM audit.audit_record WHERE entity_id = $1 ORDER BY sequence',
      [abandoned.hold.id],
    );
    expect(audit.rows).toEqual([
      { action: 'inventory.hold.placed', entity_version: 1 },
      { action: 'inventory.hold.expired', entity_version: 2 },
    ]);
  });
});

describe('Organizations provisioned before a module existed', () => {
  it('the system administrator role covers permissions added later (stored list is stale)', async () => {
    // Simulate an organization provisioned before B1: its stored administrator role lacks B1.
    // (A data fix for the test only, without triggers, so no unaudited history row is left behind.)
    const client = await admin.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(
        "UPDATE app.iam_role SET permissions = ARRAY(SELECT p FROM unnest(permissions) p WHERE p NOT LIKE 'inventory:%') WHERE organization_id = $1 AND code = 'organization_administrator'",
        [orgB],
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const stored = await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM app.iam_role r, unnest(r.permissions) p WHERE r.organization_id = $1 AND p LIKE 'inventory:%'",
      [orgB],
    );
    expect(stored.rows[0]?.n).toBe(0);
    const created = await call(h, 'POST', `${base(orgB, B1)}/room-types`, {
      token: adminB,
      body: { code: 'LATE', name: 'Added later', max_occupancy: 2 },
    });
    expect(created.status).toBe(201);
    const roles = await call<{ data: { code: string; permissions: string[] }[] }>(
      h,
      'GET',
      `/v1/organizations/${orgB}/roles`,
      { token: adminB },
    );
    const administrator = roles.body.data.find((r) => r.code === 'organization_administrator');
    expect(administrator?.permissions).toContain('inventory:room:write');
  });
});
