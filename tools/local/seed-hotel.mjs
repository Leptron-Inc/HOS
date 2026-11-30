#!/usr/bin/env node
/**
 * Seeds realistic test data into one property of the running local stack, through the public cell
 * API only (development stack, tools/local). Test data, not customer data.
 *
 *   node tools/local/seed-hotel.mjs <hotel admin user name> [organization id] [property id]
 *
 * Without IDs it uses the first organization and property the user belongs to. It creates room types
 * with rooms, a rate plan with nightly rates for the next 120 days, a few guests, and reservations
 * (one arriving today, one in house, one later). Re-running adds nothing that already exists by code.
 */
const API = process.env.HOS_API ?? 'http://127.0.0.1:5173/api';
const IDP = process.env.HOS_IDP_TOKEN ?? 'http://127.0.0.1:5173/idp/token';
const [subject, orgArg, propArg] = process.argv.slice(2);
if (!subject) {
  console.error('usage: seed-hotel.mjs <hotel admin user name> [organization id] [property id]');
  process.exit(2);
}
let businessDate = null; // the property's own date (its time zone), read from the API below
const day = (offset) =>
  new Date(Date.parse(`${businessDate}T00:00:00Z`) + offset * 86_400_000)
    .toISOString()
    .slice(0, 10);

async function call(method, path, token, body, ifMatch) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'idempotency-key': crypto.randomUUID() } : {}),
      ...(ifMatch !== undefined ? { 'if-match': `"${ifMatch}"` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  const parsed = text === '' ? {} : JSON.parse(text);
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${parsed.code ?? ''}`);
  return parsed;
}

const token = (
  await (
    await fetch(IDP, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ issuer: 'staff', subject }),
    })
  ).json()
).access_token;
const me = await call('GET', '/v1/me', token);
const org = orgArg ?? me.organizations[0];
if (!org) throw new Error(`${subject} is not a member of any organization`);
const property =
  propArg ?? (await call('GET', `/v1/organizations/${org}/properties`, token)).data[0]?.id;
if (!property) throw new Error('the organization has no property');
const base = `/v1/organizations/${org}/properties/${property}`;
businessDate = (await call('GET', `${base}/front-desk`, token)).date;

// Room types and rooms.
const existingTypes = (await call('GET', `${base}/room-types`, token)).data;
const types = {};
for (const [code, name, occupancy, floor, numbers] of [
  ['DLX', 'Deluxe King', 3, '1', ['101', '102', '103', '104']],
  ['STE', 'Harbour Suite', 4, '2', ['201', '202']],
]) {
  types[code] =
    existingTypes.find((t) => t.code === code) ??
    (await call('POST', `${base}/room-types`, token, { code, name, max_occupancy: occupancy }));
  const existingRooms = (await call('GET', `${base}/rooms?room_type_id=${types[code].id}`, token))
    .data;
  for (const number of numbers)
    if (!existingRooms.some((r) => r.number === number))
      await call('POST', `${base}/rooms`, token, { room_type_id: types[code].id, number, floor });
}

// Rate plan and nightly rates (INR, test values; tax treatment is undefined until F6).
const plans = (await call('GET', `${base}/rate-plans`, token)).data;
const plan =
  plans.find((p) => p.code === 'BAR') ??
  (await call('POST', `${base}/rate-plans`, token, {
    code: 'BAR',
    name: 'Best available rate',
    currency: 'INR',
  }));
for (const [code, amount] of [
  ['DLX', '6500'],
  ['STE', '12000'],
])
  await call('PUT', `${base}/rates`, token, {
    rate_plan_id: plan.id,
    room_type_id: types[code].id,
    from: day(-7),
    to: day(120),
    amount,
  });

// Guests.
const guests = {};
for (const g of [
  {
    given_name: 'Asha',
    family_name: 'Menon',
    email: 'asha.menon@example.com',
    phone: '+919812345678',
    nationality: 'IN',
    language: 'ml',
  },
  {
    given_name: 'Daniel',
    family_name: 'Okafor',
    email: 'daniel.okafor@example.com',
    nationality: 'NG',
    language: 'en',
  },
  {
    given_name: 'Mei',
    family_name: 'Tanaka',
    email: 'mei.tanaka@example.com',
    nationality: 'JP',
    language: 'ja',
  },
]) {
  const found = (
    await call('GET', `/v1/organizations/${org}/guests?email=${encodeURIComponent(g.email)}`, token)
  ).data;
  guests[g.family_name] =
    found[0] ?? (await call('POST', `/v1/organizations/${org}/guests`, token, g));
}

// Reservations: arriving today, in house since yesterday, and one later this month.
const existing = (await call('GET', `${base}/reservations`, token)).data;
async function reserve(guest, code, arrival, departure, adults) {
  const same = existing.find((r) => r.guest_id === guest.id && r.arrival === arrival);
  if (same) return same;
  return call('POST', `${base}/reservations`, token, {
    guest_id: guest.id,
    room_type_id: types[code].id,
    rate_plan_id: plan.id,
    arrival,
    departure,
    adults,
    source: 'phone',
    // A stay that began before today needs a reason and the back-dating permission (decision D-2).
    ...(arrival < day(0) ? { backdated_reason: 'Seed data: stay that began before today' } : {}),
  });
}
await reserve(guests.Menon, 'DLX', day(0), day(2), 2);
let inHouse = await reserve(guests.Okafor, 'STE', day(-1), day(2), 2);
if (inHouse.status === 'confirmed') {
  const rooms = (await call('GET', `${base}/rooms?room_type_id=${types.STE.id}`, token)).data;
  inHouse = await call(
    'POST',
    `${base}/reservations/${inHouse.id}/room-assignment`,
    token,
    { room_id: rooms[0].id },
    inHouse.version,
  );
  inHouse = await call(
    'POST',
    `${base}/reservations/${inHouse.id}/check-in`,
    token,
    undefined,
    inHouse.version,
  );
}
await reserve(guests.Tanaka, 'DLX', day(10), day(13), 1);

console.log(
  `Seeded organization ${org}, property ${property}: 2 room types, 6 rooms, rate plan BAR, 3 guests, 3 reservations.`,
);
