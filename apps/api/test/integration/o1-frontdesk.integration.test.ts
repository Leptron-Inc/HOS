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
 * O1 Front Desk: enriched arrivals / departures / in-house views, registration (Q-09 default), the
 * room-ready and balance-due rules with recorded overrides, room moves with housekeeping follow-up,
 * walk-ins that resume after a failure, permissions of the owning modules, tenant isolation.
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
let nextRoom = 0;
const base = () => `/v1/organizations/${orgA}/properties/${P}`;
const desk = () => `${base()}/front-desk`;
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

interface Row {
  reservation_id: string;
  confirmation_code: string;
  status: string;
  source: string;
  version: number;
  guest: { id: string; display_name: string } | null;
  room_type: { name: string } | null;
  room: { id: string; number: string; housekeeping_status: string | null } | null;
  registration_complete: boolean;
  balance: { currency: string; amount: string } | null;
  flags: Record<string, boolean>;
}
interface Res {
  id: string;
  version: number;
  status: string;
  assigned_room_id: string | null;
  code?: string;
}
interface Card {
  stay: Row;
  registration: { id_document_type: string; id_verified: boolean; version: number } | null;
  room_moves: { from_room_id: string | null; to_room_id: string; reason: string }[];
  exceptions: { kind: string; amount: string | null; reason: string }[];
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

const ifMatch = (version: number) => ({ 'if-match': `"${version}"` });
const book = async (arrival = 0, departure = 1, tokenValue = adminA): Promise<Res> =>
  (
    await call<Res>(h, 'POST', `${base()}/reservations`, {
      token: tokenValue,
      body: {
        guest_id: guestId,
        room_type_id: std,
        rate_plan_id: plan,
        arrival: day(arrival),
        departure: day(departure),
        adults: 1,
        source: 'phone',
      },
    })
  ).body;
const get = async (id: string) =>
  (await call<Res>(h, 'GET', `${base()}/reservations/${id}`, { token: adminA })).body;
const assign = (res: Res, room: string) =>
  call<Res>(h, 'POST', `${base()}/reservations/${res.id}/room-assignment`, {
    token: adminA,
    body: { room_id: room },
    headers: ifMatch(res.version),
  });
const card = async (id: string, tokenValue = adminA) =>
  (await call<Card>(h, 'GET', `${desk()}/stays/${id}`, { token: tokenValue })).body;
const setHk = (room: string, status: string) =>
  call(h, 'PUT', `${base()}/housekeeping/room-status/${room}`, {
    token: adminA,
    body: { status },
  });
const frontDeskCheckIn = (res: { id: string; version: number }, body: unknown = {}, as = adminA) =>
  call<Res & { code?: string }>(h, 'POST', `${desk()}/stays/${res.id}/check-in`, {
    token: as,
    body,
    headers: ifMatch(res.version),
  });
const frontDeskCheckOut = (res: { id: string; version: number }, body: unknown = {}, as = adminA) =>
  call<Res & { code?: string }>(h, 'POST', `${desk()}/stays/${res.id}/check-out`, {
    token: as,
    body,
    headers: ifMatch(res.version),
  });
/** A confirmed reservation with the next unused room assigned. */
async function arrival(): Promise<{ res: Res; room: string }> {
  const created = await book();
  const room = rooms[nextRoom++] ?? '';
  const assigned = await assign(created, room);
  return { res: assigned.body, room };
}
async function limitedUser(code: string, permissions: string[], subject: string) {
  const role = await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/roles`, {
    token: adminA,
    body: { code, name: code, permissions },
  });
  expect(role.status, JSON.stringify(role.body)).toBe(201);
  const invited = await call<{ user: { id: string }; invitation: { token: string } }>(
    h,
    'POST',
    `/v1/organizations/${orgA}/users`,
    { token: adminA, body: { display_name: subject, realm: 'hotel_employee' } },
  );
  const tokenValue = await token(h.staff, subject);
  await call(h, 'POST', `/v1/organizations/${orgA}/invitations/accept`, {
    token: tokenValue,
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
  return tokenValue;
}

beforeAll(async () => {
  h = await startHarness(urls);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(h, [P], 'fd-admin-a'));
  ({ adminToken: adminB } = await provisionTenant(h, [uuidv7()], 'fd-admin-b'));
  std = (
    await call<{ id: string }>(h, 'POST', `${base()}/room-types`, {
      token: adminA,
      body: { code: 'STD', name: 'Standard', max_occupancy: 2 },
    })
  ).body.id;
  for (let i = 1; i <= 40; i += 1)
    rooms.push(
      (
        await call<{ id: string }>(h, 'POST', `${base()}/rooms`, {
          token: adminA,
          body: { room_type_id: std, number: `5${String(i).padStart(2, '0')}` },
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
    body: { rate_plan_id: plan, room_type_id: std, from: day(-2), to: day(10), amount: '3000' },
  });
  guestId = (
    await call<{ id: string }>(h, 'POST', `/v1/organizations/${orgA}/guests`, {
      token: adminA,
      body: { given_name: 'Asha', family_name: 'Menon' },
    })
  ).body.id;
});
afterAll(async () => {
  await admin.end();
  await h.close();
});

describe('Arrivals, in-house and departures', () => {
  it('composes guest, room type, room, housekeeping and registration facts, and flags what needs attention', async () => {
    const unassigned = await book();
    const ready = await arrival();
    const dirty = await arrival();
    await setHk(dirty.room, 'dirty');

    const list = await call<{ date: string; data: Row[] }>(h, 'GET', `${desk()}/arrivals`, {
      token: adminA,
    });
    expect(list.status).toBe(200);
    expect(list.body.date).toBe(day(0));
    const byId = new Map(list.body.data.map((r) => [r.reservation_id, r]));
    expect(byId.get(unassigned.id)).toMatchObject({
      guest: { display_name: expect.stringContaining('Menon') as string },
      room_type: { name: 'Standard' },
      room: null,
      flags: { needs_room: true, room_not_ready: false, registration_pending: true },
    });
    expect(byId.get(ready.res.id)).toMatchObject({
      room: { housekeeping_status: 'clean' },
      flags: { needs_room: false, room_not_ready: false },
    });
    expect(byId.get(dirty.res.id)).toMatchObject({
      room: { housekeeping_status: 'dirty' },
      flags: { room_not_ready: true },
    });
    expect(byId.get(ready.res.id)?.balance).toBeNull(); // no folio before check-in
  });

  it('check-in puts the guest in house with the folio balance; departures show the same stay on its last day', async () => {
    const a = await arrival();
    const result = await frontDeskCheckIn(a.res);
    expect(result.status).toBe(200);
    expect(result.body.status).toBe('in_house');

    const inHouse = await call<{ data: Row[] }>(h, 'GET', `${desk()}/in-house`, { token: adminA });
    const row = inHouse.body.data.find((r) => r.reservation_id === a.res.id);
    expect(row?.balance).toEqual({ currency: 'INR', amount: '3000.0000' });
    expect(row?.flags.balance_due).toBe(true);

    const departures = await call<{ data: Row[] }>(
      h,
      'GET',
      `${desk()}/departures?date=${day(1)}`,
      { token: adminA },
    );
    expect(departures.body.data.map((r) => r.reservation_id)).toContain(a.res.id);
  });
});

describe('Check-in rule: the room must not be dirty', () => {
  it('refuses a dirty room, requires a reason to override, and records the override', async () => {
    const a = await arrival();
    await setHk(a.room, 'dirty');
    const refused = await frontDeskCheckIn(a.res);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('frontdesk.room_not_ready');
    expect((await get(a.res.id)).status).toBe('confirmed');

    const noReason = await frontDeskCheckIn(a.res, { accept_room_not_ready: true });
    expect(noReason.status).toBe(400);
    expect((await get(a.res.id)).status).toBe('confirmed');

    const done = await frontDeskCheckIn(a.res, {
      accept_room_not_ready: true,
      reason: 'Guest accepts; housekeeping on the way',
    });
    expect(done.status).toBe(200);
    const c = await card(a.res.id);
    expect(c.exceptions).toEqual([
      expect.objectContaining({
        kind: 'room_not_ready',
        reason: expect.stringContaining('Guest') as string,
      }),
    ]);
  });

  it('a stale version is a conflict, not a check-in', async () => {
    const a = await arrival();
    const stale = await frontDeskCheckIn({ id: a.res.id, version: a.res.version - 1 });
    expect(stale.status).toBe(409);
    expect((await get(a.res.id)).status).toBe('confirmed');
  });
});

describe('Registration (Q-09 default)', () => {
  it('is recorded, never blocks check-in, and clears the pending flag', async () => {
    const a = await arrival();
    expect((await card(a.res.id)).stay.flags.registration_pending).toBe(true);
    const put = await call<{ id_verified: boolean; version: number }>(
      h,
      'PUT',
      `${desk()}/stays/${a.res.id}/registration`,
      { token: adminA, body: { id_document_type: 'passport', id_verified: true } },
    );
    expect(put.status).toBe(200);
    expect(put.body.version).toBe(1);
    const again = await call<{ version: number }>(
      h,
      'PUT',
      `${desk()}/stays/${a.res.id}/registration`,
      { token: adminA, body: { id_document_type: 'national_id', id_verified: true } },
    );
    expect(again.body.version).toBe(2);
    const c = await card(a.res.id);
    expect(c.registration).toMatchObject({ id_document_type: 'national_id', id_verified: true });
    expect(c.stay.registration_complete).toBe(true);
    expect(c.stay.flags.registration_pending).toBe(false);

    const unregistered = await arrival();
    expect((await frontDeskCheckIn(unregistered.res)).status).toBe(200);
  });

  it('is refused for a stay that is not confirmed or in house', async () => {
    const r = await book(3, 4);
    await call(h, 'POST', `${base()}/reservations/${r.id}/cancel`, {
      token: adminA,
      headers: ifMatch(r.version),
    });
    const put = await call(h, 'PUT', `${desk()}/stays/${r.id}/registration`, {
      token: adminA,
      body: { id_document_type: 'passport', id_verified: true },
    });
    expect(put.status).toBe(409);
  });
});

describe('Check-out rule: the folio balance (Q-32 default)', () => {
  it('refuses a balance, accepts a settled folio, and the room goes to housekeeping', async () => {
    const a = await arrival();
    const inHouse = await frontDeskCheckIn(a.res);
    const refused = await frontDeskCheckOut(inHouse.body);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('frontdesk.balance_due');
    expect((await get(a.res.id)).status).toBe('in_house');

    const folio = await call<{ id: string }>(h, 'GET', `${base()}/reservations/${a.res.id}/folio`, {
      token: adminA,
    });
    await call(h, 'POST', `${base()}/folios/${folio.body.id}/payments`, {
      token: adminA,
      body: { method: 'cash', amount: '3000', reference: 'FD-1' },
    });
    await drain();
    const settled = await card(a.res.id);
    expect(settled.stay.balance?.amount).toBe('0.0000');
    expect(settled.stay.flags.balance_due).toBe(false);

    const out = await frontDeskCheckOut({ id: a.res.id, version: settled.stay.version });
    expect(out.status).toBe(200);
    expect(out.body.status).toBe('checked_out');
    await drain();
    const board = await call<{ statuses: { room_id: string; status: string }[] }>(
      h,
      'GET',
      `${base()}/housekeeping/board?date=${day(0)}`,
      { token: adminA },
    );
    expect(board.body.statuses.find((s) => s.room_id === a.room)?.status).toBe('dirty');
    expect((await card(a.res.id)).exceptions).toEqual([]);
  });

  it('an override needs a reason and folio:close, leaves the folio open, and is recorded with the amount', async () => {
    const a = await arrival();
    const inHouse = await frontDeskCheckIn(a.res);

    const clerk = await limitedUser(
      'deskclerk',
      ['reservation:read', 'reservation:stay:manage', 'folio:read', 'crm:guest:read'],
      'fd-clerk',
    );
    const denied = await frontDeskCheckOut(
      inHouse.body,
      { balance_exception_reason: 'Company will pay' },
      clerk,
    );
    expect(denied.status).toBe(403);
    expect((await get(a.res.id)).status).toBe('in_house');

    const short = await frontDeskCheckOut(inHouse.body, { balance_exception_reason: 'x' });
    expect(short.status).toBe(400);

    const out = await frontDeskCheckOut(inHouse.body, {
      balance_exception_reason: 'Company account, invoice to follow',
    });
    expect(out.status).toBe(200);
    const c = await card(a.res.id);
    expect(c.exceptions).toEqual([
      expect.objectContaining({
        kind: 'balance_due',
        amount: '3000.0000',
        reason: expect.stringContaining('Company') as string,
      }),
    ]);
    expect(c.stay.balance?.amount).toBe('3000.0000'); // nothing was waived

    const list = await call<{ data: { kind: string; reservation_id: string }[] }>(
      h,
      'GET',
      `${desk()}/exceptions?from=${day(0)}&to=${day(0)}`,
      { token: adminA },
    );
    expect(
      list.body.data.some((e) => e.reservation_id === a.res.id && e.kind === 'balance_due'),
    ).toBe(true);
  });
});

describe('Room moves', () => {
  it('moves an in-house guest, records why, makes the old room dirty, and refuses conflicts', async () => {
    const a = await arrival();
    const inHouse = await frontDeskCheckIn(a.res);
    const target = rooms[nextRoom++] ?? '';

    const same = await call<{ code?: string }>(h, 'POST', `${desk()}/stays/${a.res.id}/room-move`, {
      token: adminA,
      body: { room_id: a.room, reason: 'No change' },
      headers: ifMatch(inHouse.body.version),
    });
    expect(same.status).toBe(409);
    expect(same.body.code).toBe('frontdesk.same_room');

    const noReason = await call(h, 'POST', `${desk()}/stays/${a.res.id}/room-move`, {
      token: adminA,
      body: { room_id: target, reason: '' },
      headers: ifMatch(inHouse.body.version),
    });
    expect(noReason.status).toBe(400);

    const moved = await call<{
      reservation: { assigned_room_id: string; version: number };
      old_room_marked_dirty: boolean;
    }>(h, 'POST', `${desk()}/stays/${a.res.id}/room-move`, {
      token: adminA,
      body: { room_id: target, reason: 'Air conditioning fault' },
      headers: ifMatch(inHouse.body.version),
    });
    expect(moved.status).toBe(200);
    expect(moved.body.reservation.assigned_room_id).toBe(target);
    expect(moved.body.old_room_marked_dirty).toBe(true);

    const c = await card(a.res.id);
    expect(c.stay.room?.id).toBe(target);
    expect(c.room_moves).toEqual([
      expect.objectContaining({
        from_room_id: a.room,
        to_room_id: target,
        reason: 'Air conditioning fault',
      }),
    ]);
    const board = await call<{ statuses: { room_id: string; status: string }[] }>(
      h,
      'GET',
      `${base()}/housekeeping/board?date=${day(0)}`,
      { token: adminA },
    );
    expect(board.body.statuses.find((s) => s.room_id === a.room)?.status).toBe('dirty');

    // A room another guest holds is refused by B2 and nothing is recorded.
    const other = await arrival();
    const clash = await call<{ code?: string }>(
      h,
      'POST',
      `${desk()}/stays/${a.res.id}/room-move`,
      {
        token: adminA,
        body: { room_id: other.room, reason: 'Try an occupied room' },
        headers: ifMatch(moved.body.reservation.version),
      },
    );
    expect(clash.status).toBe(409);
    expect((await card(a.res.id)).room_moves).toHaveLength(1);
  });

  it('a room change before arrival does not dirty the first room', async () => {
    const a = await arrival();
    const target = rooms[nextRoom++] ?? '';
    const moved = await call<{ old_room_marked_dirty: boolean }>(
      h,
      'POST',
      `${desk()}/stays/${a.res.id}/room-move`,
      {
        token: adminA,
        body: { room_id: target, reason: 'Guest asked for a quieter room' },
        headers: ifMatch(a.res.version),
      },
    );
    expect(moved.status).toBe(200);
    expect(moved.body.old_room_marked_dirty).toBe(false);
    const row = (await card(a.res.id)).stay;
    expect(row.room?.housekeeping_status).toBe('clean');
  });
});

describe('Walk-ins', () => {
  it('creates the guest, the reservation, the room and the check-in in one request, once', async () => {
    const key = uuidv7();
    const body = {
      guest: { new: { given_name: 'Walk', family_name: 'Inn' } },
      room_type_id: std,
      rate_plan_id: plan,
      nights: 2,
      adults: 2,
    };
    const first = await call<{
      guest_id: string;
      reservation: Res & { arrival: string; departure: string; source: string };
      completed: string[];
    }>(h, 'POST', `${desk()}/walk-ins`, { token: adminA, body, idempotencyKey: key });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.completed).toEqual(['guest', 'reservation', 'room', 'check_in']);
    expect(first.body.reservation).toMatchObject({
      status: 'in_house',
      arrival: day(0),
      departure: day(2),
      source: 'walk_in',
    });
    const replay = await call<{ guest_id: string; reservation: Res }>(
      h,
      'POST',
      `${desk()}/walk-ins`,
      { token: adminA, body, idempotencyKey: key },
    );
    expect(replay.status).toBe(201);
    expect(replay.body.reservation.id).toBe(first.body.reservation.id);
    expect(replay.body.guest_id).toBe(first.body.guest_id);
    const count = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM app.res_reservation WHERE organization_id = $1 AND source = 'walk_in'`,
      [orgA],
    );
    expect(count.rows[0]?.n).toBe(1);
  });

  it('uses an existing profile and can stop short of check-in', async () => {
    const r = await call<{ completed: string[]; reservation: Res }>(
      h,
      'POST',
      `${desk()}/walk-ins`,
      {
        token: adminA,
        body: {
          guest: { guest_id: guestId },
          room_type_id: std,
          rate_plan_id: plan,
          nights: 1,
          adults: 1,
          check_in: false,
        },
      },
    );
    expect(r.status).toBe(201);
    expect(r.body.completed).toEqual(['reservation', 'room']);
    expect(r.body.reservation.status).toBe('confirmed');
  });

  it('stops when no clean room exists and resumes with the same key once one is ready', async () => {
    // Every free room is dirty.
    const free = await call<{ data: { id: string }[] }>(h, 'GET', `${base()}/rooms`, {
      token: adminA,
    });
    const taken = await admin.query<{ room_id: string }>(
      `SELECT DISTINCT room_id FROM app.res_room_night WHERE organization_id = $1 AND stay_date >= $2`,
      [orgA, day(0)],
    );
    const busy = new Set(taken.rows.map((x) => x.room_id));
    const open = free.body.data.map((x) => x.id).filter((id) => !busy.has(id));
    expect(open.length).toBeGreaterThan(0);
    for (const id of open) await setHk(id, 'dirty');

    const key = uuidv7();
    const body = {
      guest: { new: { given_name: 'Late', family_name: 'Arrival' } },
      room_type_id: std,
      rate_plan_id: plan,
      nights: 1,
      adults: 1,
    };
    const stuck = await call<{ code?: string }>(h, 'POST', `${desk()}/walk-ins`, {
      token: adminA,
      body,
      idempotencyKey: key,
    });
    expect(stuck.status).toBe(409);
    expect(stuck.body.code).toBe('frontdesk.no_room_ready');
    const arrivals = await call<{ data: Row[] }>(h, 'GET', `${desk()}/arrivals`, { token: adminA });
    const waiting = arrivals.body.data.find((r) => r.flags.needs_room && r.source === 'walk_in');
    expect(waiting).toBeDefined(); // the reservation exists and shows at the desk

    await setHk(open[0] ?? '', 'clean');
    const resumed = await call<{ completed: string[]; reservation: Res }>(
      h,
      'POST',
      `${desk()}/walk-ins`,
      { token: adminA, body, idempotencyKey: key },
    );
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(201);
    expect(resumed.body.reservation.status).toBe('in_house');
    expect(resumed.body.reservation.id).toBe(waiting?.reservation_id);
    expect(resumed.body.completed).toEqual(['guest', 'reservation', 'room', 'check_in']);
  });
});

describe('Permissions and isolation', () => {
  it('shows only what the caller may read of the owning modules, and nothing without reservation:read', async () => {
    const reader = await limitedUser('resreader', ['reservation:read'], 'fd-reader');
    const list = await call<{ data: Row[] }>(h, 'GET', `${desk()}/in-house`, { token: reader });
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThan(0);
    for (const r of list.body.data) {
      expect(r.guest).toBeNull(); // no crm:guest:read
      expect(r.balance).toBeNull(); // no folio:read
      if (r.room !== null) expect(r.room.housekeeping_status).toBeNull(); // no housekeeping:read
    }
    const nothing = await limitedUser('hkonly', ['housekeeping:read'], 'fd-hk');
    expect((await call(h, 'GET', `${desk()}/arrivals`, { token: nothing })).status).toBe(403);
    const cannotAct = await arrival();
    const denied = await frontDeskCheckIn(cannotAct.res, {}, reader);
    expect(denied.status, JSON.stringify(denied.body)).toBe(403);
    expect((await get(cannotAct.res.id)).status).toBe('confirmed');
  });

  it('another organization sees nothing of this property', async () => {
    for (const path of ['arrivals', 'in-house', 'departures'])
      expect((await call(h, 'GET', `${desk()}/${path}`, { token: adminB })).status).toBe(404);
    const a = await arrival();
    expect((await call(h, 'GET', `${desk()}/stays/${a.res.id}`, { token: adminB })).status).toBe(
      404,
    );
    expect((await frontDeskCheckIn(a.res, {}, adminB)).status).toBe(404);
  });
});
