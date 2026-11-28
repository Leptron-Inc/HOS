import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { loadConfig } from '../../src/config/app-config.js';
import { uuidv7 } from '../../src/kernel/ids.js';
import { WorkerRuntime } from '../../src/platform/worker/worker-runtime.js';
import { call, provisionTenant, startHarness, type Harness } from '../support/http-harness.js';

/**
 * B3 CRM & Guest Profile (SPEC_B3): profiles, validation, audited reads, concurrent updates,
 * cross-tenant isolation, append-only consent history, duplicate detection, merging, and the P7
 * access-export and erasure participation (with the retention safeguard), on real PostgreSQL.
 */
const urls = inject('hosDb');
let h: Harness;
let admin: pg.Pool;
let orgA: string;
let orgB: string;
let adminA: string;
let adminB: string;
const guests = (o: string) => `/v1/organizations/${o}/guests`;

interface Guest {
  id: string;
  given_name: string | null;
  family_name: string | null;
  email: string | null;
  phone: string | null;
  status: string;
  merged_into: string | null;
  version: number;
  code?: string;
}

async function createGuest(
  body: Record<string, unknown>,
  token = adminA,
  o = orgA,
): Promise<Guest> {
  const created = await call<Guest>(h, 'POST', guests(o), { token, body });
  expect(created.status).toBe(201);
  return created.body;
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
      HOS_DOCUMENT_STORAGE_DIR: h.config.storage.documentStorageDir ?? '',
      HOS_DOCUMENT_ENCRYPTION_KEY: h.config.storage.documentEncryptionKey ?? '',
    }),
  );
}
async function drain(): Promise<void> {
  const w = worker();
  try {
    for (let i = 0; i < 6; i += 1) await w.tick();
    await w.runDataExports();
  } finally {
    await w.stop();
  }
}

beforeAll(async () => {
  h = await startHarness(urls);
  admin = new pg.Pool({ connectionString: urls.admin, max: 2 });
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(
    h,
    [uuidv7()],
    'crm-admin-a',
  ));
  ({ organizationId: orgB, adminToken: adminB } = await provisionTenant(
    h,
    [uuidv7()],
    'crm-admin-b',
  ));
});
afterAll(async () => {
  await admin.end();
  await h.close();
});

describe('Guest profiles', () => {
  it('creates idempotently, validates input, and audits every read', async () => {
    const key = uuidv7();
    const body = {
      given_name: 'Asha',
      family_name: 'Menon',
      email: 'asha@example.com',
      phone: '+919812345678',
    };
    const first = await call<Guest>(h, 'POST', guests(orgA), {
      token: adminA,
      body,
      idempotencyKey: key,
    });
    const replay = await call<Guest>(h, 'POST', guests(orgA), {
      token: adminA,
      body,
      idempotencyKey: key,
    });
    expect(first.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    for (const bad of [
      { ...body, email: 'not-an-email' },
      { ...body, phone: '98123' },
      { ...body, date_of_birth: '2999-01-01' },
      { ...body, national_id: 'X' },
    ]) {
      expect((await call(h, 'POST', guests(orgA), { token: adminA, body: bad })).status).toBe(400);
    }
    const read = await call<Guest>(h, 'GET', `${guests(orgA)}/${first.body.id}`, { token: adminA });
    expect(read.status).toBe(200);
    expect(read.headers.get('cache-control')).toBe('no-store');
    const audits = await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit.audit_record WHERE entity_id = $1 AND action = 'crm.guest.read'",
      [first.body.id],
    );
    expect(audits.rows[0]?.n).toBe(1);
    const found = await call<{ data: { id: string }[] }>(h, 'GET', `${guests(orgA)}?q=men`, {
      token: adminA,
    });
    expect(found.body.data.map((g) => g.id)).toContain(first.body.id);
  });

  it('concurrent updates with the same version: exactly one succeeds', async () => {
    const g = await createGuest({ given_name: 'Ravi', family_name: 'Kumar' });
    const results = await Promise.all(
      ['Ravindra', 'Ravi K.'].map((given_name) =>
        call<Guest>(h, 'PATCH', `${guests(orgA)}/${g.id}`, {
          token: adminA,
          body: { given_name },
          headers: { 'if-match': `"${g.version}"` },
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const stale = await call(h, 'PATCH', `${guests(orgA)}/${g.id}`, {
      token: adminA,
      body: { notes: 'late writer' },
      headers: { 'if-match': `"${g.version}"` },
    });
    expect(stale.status).toBe(409);
  });

  it('another organization can neither read nor find a guest', async () => {
    const g = await createGuest({
      given_name: 'Private',
      family_name: 'Guest',
      email: 'private@example.com',
    });
    expect((await call(h, 'GET', `${guests(orgA)}/${g.id}`, { token: adminB })).status).toBe(404);
    expect((await call(h, 'GET', `${guests(orgB)}/${g.id}`, { token: adminB })).status).toBe(404);
    const search = await call<{ data: unknown[] }>(
      h,
      'GET',
      `${guests(orgB)}?email=private@example.com`,
      {
        token: adminB,
      },
    );
    expect(search.body.data).toEqual([]);
  });
});

describe('Consent', () => {
  it('is append-only: history keeps every record and the latest is current', async () => {
    const g = await createGuest({ given_name: 'Meera', family_name: 'Nair' });
    const record = (status: string) =>
      call(h, 'POST', `${guests(orgA)}/${g.id}/consents`, {
        token: adminA,
        body: { purpose: 'marketing', channel: 'email', status },
      });
    expect((await record('granted')).status).toBe(201);
    expect((await record('withdrawn')).status).toBe(201);
    const consents = await call<{ current: { status: string }[]; history: { status: string }[] }>(
      h,
      'GET',
      `${guests(orgA)}/${g.id}/consents`,
      { token: adminA },
    );
    expect(consents.body.current).toEqual([expect.objectContaining({ status: 'withdrawn' })]);
    expect(consents.body.history.map((c) => c.status)).toEqual(['withdrawn', 'granted']);
    const privileges = await admin.query<{ upd: boolean; del: boolean }>(
      "SELECT has_table_privilege('hos_app', 'app.crm_consent', 'UPDATE') AS upd, has_table_privilege('hos_app', 'app.crm_consent', 'DELETE') AS del",
    );
    expect(privileges.rows[0]).toEqual({ upd: false, del: false });
  });
});

describe('Duplicates and merging', () => {
  it('detects duplicates by email, phone, or name with date of birth', async () => {
    const a = await createGuest({
      given_name: 'John',
      family_name: 'Doe',
      email: 'John.Doe@Example.com',
      date_of_birth: '1980-05-01',
    });
    const byEmail = await createGuest({
      given_name: 'Jon',
      family_name: 'Doe',
      email: 'john.doe@example.com',
    });
    const byName = await createGuest({
      given_name: 'john',
      family_name: 'DOE',
      date_of_birth: '1980-05-01',
    });
    await createGuest({ given_name: 'John', family_name: 'Doe' }); // same name, no date of birth: not a candidate
    const dup = await call<{ data: { guest: { id: string }; reasons: string[] }[] }>(
      h,
      'GET',
      `${guests(orgA)}/${a.id}/duplicates`,
      { token: adminA },
    );
    expect(dup.body.data).toHaveLength(2);
    expect(dup.body.data.find((d) => d.guest.id === byEmail.id)?.reasons).toEqual(['email']);
    expect(dup.body.data.find((d) => d.guest.id === byName.id)?.reasons).toEqual([
      'name_and_date_of_birth',
    ]);
  });

  it('merges with audit: survivor keeps its values, fills gaps, consent history follows; merged profiles are frozen', async () => {
    const survivor = await createGuest({
      given_name: 'Priya',
      family_name: 'Shah',
      email: 'priya@example.com',
    });
    const duplicate = await createGuest({
      given_name: 'Priya',
      family_name: 'S',
      email: 'priya@example.com',
      phone: '+919800000001',
    });
    await call(h, 'POST', `${guests(orgA)}/${duplicate.id}/consents`, {
      token: adminA,
      body: { purpose: 'service_messages', channel: 'sms', status: 'granted' },
    });
    const merged = await call<Guest>(h, 'POST', `${guests(orgA)}/${survivor.id}/merge`, {
      token: adminA,
      body: {
        merged_guest_id: duplicate.id,
        merged_version: duplicate.version,
        reason: 'Same guest, two bookings',
      },
      headers: { 'if-match': `"${survivor.version}"` },
    });
    expect(merged.status).toBe(200);
    expect(merged.body).toMatchObject({ family_name: 'Shah', phone: '+919800000001' });
    const absorbed = await call<Guest>(h, 'GET', `${guests(orgA)}/${duplicate.id}`, {
      token: adminA,
    });
    expect(absorbed.body).toMatchObject({ status: 'merged', merged_into: survivor.id });
    const consents = await call<{ current: { channel: string }[] }>(
      h,
      'GET',
      `${guests(orgA)}/${survivor.id}/consents`,
      { token: adminA },
    );
    expect(consents.body.current.map((c) => c.channel)).toContain('sms');
    const edit = await call<Guest>(h, 'PATCH', `${guests(orgA)}/${duplicate.id}`, {
      token: adminA,
      body: { notes: 'x' },
      headers: { 'if-match': `"${absorbed.body.version}"` },
    });
    expect(edit.status).toBe(409);
    const audit = await admin.query<{ action: string }>(
      "SELECT action FROM audit.audit_record WHERE entity_id IN ($1, $2) AND action LIKE 'crm.guest.merge%' ORDER BY sequence",
      [survivor.id, duplicate.id],
    );
    expect(audit.rows.map((r) => r.action)).toEqual([
      'crm.guest.merge_survivor',
      'crm.guest.merged',
    ]);
  });

  it('opposite concurrent merges cannot both succeed (no deadlock, no cycle)', async () => {
    const a = await createGuest({ given_name: 'Cyc', family_name: 'One' });
    const b = await createGuest({ given_name: 'Cyc', family_name: 'Two' });
    const [ab, ba] = await Promise.all([
      call(h, 'POST', `${guests(orgA)}/${a.id}/merge`, {
        token: adminA,
        body: { merged_guest_id: b.id, merged_version: b.version, reason: 'test' },
        headers: { 'if-match': `"${a.version}"` },
      }),
      call(h, 'POST', `${guests(orgA)}/${b.id}/merge`, {
        token: adminA,
        body: { merged_guest_id: a.id, merged_version: a.version, reason: 'test' },
        headers: { 'if-match': `"${b.version}"` },
      }),
    ]);
    expect([ab.status, ba.status].sort()).toEqual([200, 409]);
  });
});

describe('Data-subject requests for guests (P7)', () => {
  it('access export contains only this guest, and is downloadable after approval', async () => {
    const g = await createGuest({
      given_name: 'Export',
      family_name: 'Me',
      email: 'export@example.com',
    });
    await createGuest({ given_name: 'Someone', family_name: 'Else', email: 'else@example.com' });
    const created = await call<{ id: string; version: number }>(
      h,
      'POST',
      `/v1/organizations/${orgA}/data-requests`,
      {
        token: adminA,
        body: { request_type: 'access', subject_type: 'guest', subject_id: g.id },
      },
    );
    expect(created.status).toBe(201);
    const approved = await call(
      h,
      'POST',
      `/v1/organizations/${orgA}/data-requests/${created.body.id}/approve`,
      {
        token: adminA,
        headers: { 'if-match': `"${created.body.version}"` },
      },
    );
    expect(approved.status).toBe(200);
    await drain();
    const download = await fetch(
      `${h.baseUrl}/v1/organizations/${orgA}/data-requests/${created.body.id}/export`,
      {
        headers: { authorization: `Bearer ${adminA}` },
      },
    );
    expect(download.status).toBe(200);
    const text = await download.text();
    expect(text).toContain('export@example.com');
    expect(text).not.toContain('else@example.com');
  });

  it('erasure removes personal data from the profile and its history, keeps consent evidence, and completes', async () => {
    const g = await createGuest({
      given_name: 'Erase',
      family_name: 'Me',
      email: 'erase@example.com',
      date_of_birth: '1990-01-01',
    });
    await call(h, 'POST', `${guests(orgA)}/${g.id}/consents`, {
      token: adminA,
      body: { purpose: 'marketing', channel: 'email', status: 'granted' },
    });
    const request = await call<{ id: string }>(
      h,
      'POST',
      `/v1/organizations/${orgA}/data-requests`,
      {
        token: adminA,
        body: { request_type: 'erasure', subject_type: 'guest', subject_id: g.id },
      },
    );
    expect(request.status).toBe(201);
    await drain();
    const after = await call<Guest>(h, 'GET', `${guests(orgA)}/${g.id}`, { token: adminA });
    expect(after.body).toMatchObject({
      status: 'erased',
      given_name: null,
      family_name: null,
      email: null,
    });
    const history = await admin.query<{
      given_name: string | null;
      email: string | null;
      erased_at: Date | null;
    }>('SELECT given_name, email, erased_at FROM app.crm_guest_history WHERE entity_id = $1', [
      g.id,
    ]);
    expect(history.rows.length).toBeGreaterThan(1);
    expect(
      history.rows.every((r) => r.given_name === null && r.email === null && r.erased_at !== null),
    ).toBe(true);
    const consents = await admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM app.crm_consent WHERE guest_id = $1',
      [g.id],
    );
    expect(consents.rows[0]?.n).toBe(1);
    const status = await call<{ status: string }>(
      h,
      'GET',
      `/v1/organizations/${orgA}/data-requests/${request.body.id}`,
      { token: adminA },
    );
    expect(status.body.status).toBe('completed');
  });

  it('erasure is deferred while the guest has a current or upcoming stay (retention safeguard)', async () => {
    const g = await createGuest({
      given_name: 'Staying',
      family_name: 'Guest',
      email: 'staying@example.com',
    });
    const property = await admin.query<{ id: string }>(
      'SELECT id FROM app.tenant_property WHERE organization_id = $1 LIMIT 1',
      [orgA],
    );
    await admin.query(
      "INSERT INTO app.crm_guest_stay (organization_id, reservation_id, guest_id, property_id, arrival, departure, status, updated_by) VALUES ($1, $2, $3, $4, '2027-06-01', '2027-06-03', 'confirmed', $5)",
      [orgA, uuidv7(), g.id, property.rows[0]?.id, uuidv7()],
    );
    const request = await call<{ id: string }>(
      h,
      'POST',
      `/v1/organizations/${orgA}/data-requests`,
      {
        token: adminA,
        body: { request_type: 'erasure', subject_type: 'guest', subject_id: g.id },
      },
    );
    await drain();
    const after = await call<Guest>(h, 'GET', `${guests(orgA)}/${g.id}`, { token: adminA });
    expect(after.body).toMatchObject({ status: 'active', email: 'staying@example.com' });
    const status = await call<{ status: string }>(
      h,
      'GET',
      `/v1/organizations/${orgA}/data-requests/${request.body.id}`,
      { token: adminA },
    );
    // The request stays open (not completed) until the stay is over and erasure is retried.
    expect(['received', 'processing']).toContain(status.body.status);
    const deferred = await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit.audit_record WHERE entity_id = $1 AND action = 'crm.guest.erasure_deferred'",
      [g.id],
    );
    expect(deferred.rows[0]?.n).toBe(1);
  });
});
