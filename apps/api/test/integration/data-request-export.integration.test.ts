import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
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
 * Access-request fulfilment and secure export (closure item B). Requests are reviewed through the
 * API, fulfilled by the worker export job, downloaded through the API, and expire. Exports are
 * stored encrypted in the local document storage (development/test adapter; S3 + KMS is item E).
 */
const urls = inject('hosDb');
let h: Harness;
let orgA: string;
let orgB: string;
let adminA: string;
let adminB: string;
const workers: WorkerRuntime[] = [];
const org = (id: string) => `/v1/organizations/${id}`;
const LONG_NAME = `Export Subject ${'x'.repeat(185)}`; // 200 characters

type RequestView = {
  id: string;
  status: string;
  version: number;
  failure_code: string | null;
  export: {
    available: boolean;
    size_bytes: number;
    sha256: string;
    expires_at: string;
    purged_at: string | null;
  } | null;
};

function worker(env: Record<string, string> = {}): WorkerRuntime {
  const w = new WorkerRuntime(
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
      ...env,
    }),
  );
  workers.push(w);
  return w;
}

async function admin<T extends pg.QueryResultRow>(
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  const c = new pg.Client({ connectionString: urls.admin });
  await c.connect();
  try {
    return (await c.query<T>(text, values)).rows;
  } finally {
    await c.end();
  }
}

const storedObjects = () => {
  const dir = h.config.storage.documentStorageDir ?? '';
  if (!existsSync(dir)) return 0;
  const walk = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(d, e.name)) : [e.name],
    );
  return walk(dir).length;
};

async function subject(name = LONG_NAME): Promise<string> {
  const invited = await call<{ user: { id: string } }>(h, 'POST', `${org(orgA)}/users`, {
    token: adminA,
    body: { display_name: name, realm: 'hotel_employee' },
  });
  expect(invited.status).toBe(201);
  return invited.body.user.id;
}

async function accessRequest(subjectId: string): Promise<RequestView> {
  const created = await call<RequestView>(h, 'POST', `${org(orgA)}/data-requests`, {
    token: adminA,
    body: { request_type: 'access', subject_type: 'user', subject_id: subjectId },
  });
  expect(created.status).toBe(201);
  expect(created.body.status).toBe('received');
  return created.body;
}

const get = async (id: string) =>
  (await call<RequestView>(h, 'GET', `${org(orgA)}/data-requests/${id}`, { token: adminA })).body;

const review = (id: string, decision: 'approve' | 'reject', version: number, tokenValue = adminA) =>
  call<RequestView & { code?: string; type?: string }>(
    h,
    'POST',
    `${org(orgA)}/data-requests/${id}/${decision}`,
    {
      token: tokenValue,
      headers: { 'if-match': `"${version}"` },
    },
  );

beforeAll(async () => {
  h = await startHarness(urls);
  ({ organizationId: orgA, adminToken: adminA } = await provisionTenant(
    h,
    [uuidv7()],
    'export-admin-a',
  ));
  ({ organizationId: orgB, adminToken: adminB } = await provisionTenant(
    h,
    [uuidv7()],
    'export-admin-b',
  ));
});
afterAll(async () => {
  for (const w of workers) await w.stop();
  await h.close();
});

describe('access request lifecycle', () => {
  it('is never fulfilled before approval; after approval the worker exports, and the download is audited', async () => {
    const subjectId = await subject();
    const request = await accessRequest(subjectId);
    const w = worker();
    expect(await w.runDataExports()).toBe(0);
    expect((await get(request.id)).status).toBe('received');
    const early = await call<{ type: string }>(
      h,
      'GET',
      `${org(orgA)}/data-requests/${request.id}/export`,
      { token: adminA },
    );
    expect(early.status).toBe(409);

    const approved = await review(request.id, 'approve', request.version);
    expect(approved.status).toBe(200);
    expect(approved.body.status).toBe('approved');
    const before = storedObjects();
    expect(await w.runDataExports()).toBe(1);
    const done = await get(request.id);
    expect(done.status).toBe('completed');
    expect(done.export).toMatchObject({ available: true, purged_at: null });
    expect(done.export?.size_bytes).toBeGreaterThan(1024); // the export_too_large case below relies on this
    expect(storedObjects()).toBe(before + 1);
    expect(JSON.stringify(done)).not.toMatch(/storage_key/); // the storage key never leaves the server

    const download = await fetch(`${h.baseUrl}${org(orgA)}/data-requests/${request.id}/export`, {
      headers: { authorization: `Bearer ${adminA}` },
    });
    expect(download.status).toBe(200);
    expect(download.headers.get('cache-control')).toBe('no-store');
    const body = Buffer.from(await download.arrayBuffer());
    expect(download.headers.get('digest')).toBe(
      `sha-256=${Buffer.from(done.export?.sha256 ?? '', 'hex').toString('base64')}`,
    );
    const document = JSON.parse(body.toString('utf8')) as {
      format: string;
      subject_id: string;
      organization_id: string;
      modules: { iam: { record_type: string; display_name?: string; id?: string }[] };
    };
    expect(document).toMatchObject({
      format: 'hos.data_export.v1',
      subject_id: subjectId,
      organization_id: orgA,
    });
    expect(document.modules.iam.find((r) => r.record_type === 'user')).toMatchObject({
      id: subjectId,
      display_name: LONG_NAME,
    });
    expect(document.modules.iam.some((r) => r.record_type === 'user_version')).toBe(true);
    // Data minimization: nothing about other people (the administrator) is included.
    expect(body.toString('utf8')).not.toContain('First Admin');

    const actions = (
      await admin<{ action: string }>(
        'SELECT action FROM audit.audit_record WHERE organization_id = $1 AND entity_id = $2 ORDER BY sequence',
        [orgA, request.id],
      )
    ).map((r) => r.action);
    expect(actions).toEqual([
      'compliance.data_request.received',
      'compliance.data_request.approved',
      'compliance.data_request.processing',
      'compliance.data_request.completed',
      'compliance.data_request.export_downloaded',
    ]);
  });

  it('a rejected request is never exported and cannot be approved afterwards', async () => {
    const request = await accessRequest(await subject('Rejected Subject'));
    const rejected = await review(request.id, 'reject', request.version);
    expect(rejected.body.status).toBe('rejected');
    expect(await worker().runDataExports()).toBe(0);
    expect((await get(request.id)).status).toBe('rejected');
    const again = await review(request.id, 'approve', rejected.body.version);
    expect(again.status).toBe(409);
    expect(again.body.type).toBe('urn:hos:problem:compliance.request_not_reviewable');
  });
});

describe('authorization and tenant isolation', () => {
  it('review and download are privileged: no MFA, no access; other tenants see nothing', async () => {
    const request = await accessRequest(await subject('Guarded Subject'));
    const noMfa = await token(h.staff, 'export-admin-a', { mfa: false });
    const denied = await review(request.id, 'approve', request.version, noMfa);
    expect(denied.status).toBe(403);
    expect(denied.body.type).toBe('urn:hos:problem:iam.mfa_required');
    expect((await review(request.id, 'approve', request.version)).status).toBe(200);
    await worker().runDataExports();
    expect(
      (await call(h, 'GET', `${org(orgA)}/data-requests/${request.id}/export`, { token: noMfa }))
        .status,
    ).toBe(403);
    // Another organization's administrator: neither through their own tenant nor through ours.
    expect(
      (await call(h, 'GET', `${org(orgB)}/data-requests/${request.id}/export`, { token: adminB }))
        .status,
    ).toBe(404);
    expect(
      (await call(h, 'GET', `${org(orgA)}/data-requests/${request.id}/export`, { token: adminB }))
        .status,
    ).toBe(404);
    expect(
      (
        await call(h, 'POST', `${org(orgB)}/data-requests/${request.id}/approve`, {
          token: adminB,
          headers: { 'if-match': '"1"' },
        })
      ).status,
    ).toBe(404);
  });

  it('the stored export cannot be decrypted under another organization', async () => {
    const [row] = await admin<{ export_storage_key: string }>(
      'SELECT export_storage_key FROM app.sec_data_request WHERE organization_id = $1 AND export_storage_key IS NOT NULL LIMIT 1',
      [orgA],
    );
    const { LocalEncryptedDocumentStorage } =
      await import('../../src/modules/documents/public/index.js');
    const storage = new LocalEncryptedDocumentStorage(
      h.config.storage.documentStorageDir ?? '',
      h.config.storage.documentEncryptionKey ?? '',
    );
    await expect(
      storage.get({ organizationId: orgB, propertyId: null }, row?.export_storage_key ?? ''),
    ).rejects.toThrow();
    expect(
      (await storage.get({ organizationId: orgA, propertyId: null }, row?.export_storage_key ?? ''))
        .length,
    ).toBeGreaterThan(0);
  });
});

describe('expiry', () => {
  it('an expired export cannot be downloaded, and the purge deletes its content and is audited', async () => {
    const request = await accessRequest(await subject('Expiring Subject'));
    await review(request.id, 'approve', request.version);
    const w = worker();
    await w.runDataExports();
    await admin(
      "UPDATE app.sec_data_request SET export_expires_at = now() - interval '1 second' WHERE id = $1",
      [request.id],
    );
    const expired = await call<{ type: string }>(
      h,
      'GET',
      `${org(orgA)}/data-requests/${request.id}/export`,
      { token: adminA },
    );
    expect(expired.status).toBe(409);
    expect(expired.body.type).toBe('urn:hos:problem:compliance.export_expired');
    const before = storedObjects();
    expect(await w.runDataExportExpiry()).toBeGreaterThanOrEqual(1);
    expect(storedObjects()).toBe(before - 1);
    const view = await get(request.id);
    expect(view.status).toBe('completed');
    expect(view.export).toMatchObject({ available: false });
    expect(view.export?.purged_at).not.toBeNull();
    const [audit] = await admin<{ action: string }>(
      'SELECT action FROM audit.audit_record WHERE entity_id = $1 ORDER BY sequence DESC LIMIT 1',
      [request.id],
    );
    expect(audit?.action).toBe('compliance.data_request.export_expired');
  });
});

describe('failures', () => {
  it('an export above the size bound fails permanently and is never marked completed', async () => {
    const request = await accessRequest(await subject());
    await review(request.id, 'approve', request.version);
    const before = storedObjects();
    await worker({ DATA_EXPORT_MAX_BYTES: '1024' }).runDataExports();
    const view = await get(request.id);
    expect(view).toMatchObject({
      status: 'failed',
      failure_code: 'export_too_large',
      export: null,
    });
    expect(storedObjects()).toBe(before);
  });

  it('a participant module without an exporter fails the request instead of completing it', async () => {
    const request = await accessRequest(await subject('Uncovered Subject'));
    await review(request.id, 'approve', request.version);
    await admin(
      "UPDATE app.sec_data_request SET required_modules = '{iam,unknown_module}' WHERE id = $1",
      [request.id],
    );
    await worker().runDataExports();
    expect(await get(request.id)).toMatchObject({
      status: 'failed',
      failure_code: 'exporter_missing',
    });
  });

  it('a storage outage leaves the request processing; after the lease, a later attempt completes it', async () => {
    const request = await accessRequest(await subject('Retried Subject'));
    await review(request.id, 'approve', request.version);
    const outage = worker({
      HOS_DOCUMENT_STORAGE_DIR: '',
      HOS_DOCUMENT_ENCRYPTION_KEY: '',
      DATA_EXPORT_LEASE_MS: '1000',
    });
    expect(await outage.runDataExports()).toBe(0);
    expect((await get(request.id)).status).toBe('processing');
    const healthy = worker({ DATA_EXPORT_LEASE_MS: '1000' });
    expect(await healthy.runDataExports()).toBe(0); // the lease is still held
    await new Promise((r) => setTimeout(r, 1_100));
    expect(await healthy.runDataExports()).toBe(1);
    expect((await get(request.id)).status).toBe('completed');
  });

  it('concurrent workers complete a request exactly once and leave no orphaned content', async () => {
    const request = await accessRequest(await subject('Concurrent Subject'));
    await review(request.id, 'approve', request.version);
    const before = storedObjects();
    const results = await Promise.all([
      worker().runDataExports(),
      worker().runDataExports(),
      worker().runDataExports(),
    ]);
    expect(results.reduce((a, b) => a + b, 0)).toBe(1);
    expect((await get(request.id)).status).toBe('completed');
    expect(storedObjects()).toBe(before + 1);
  });

  it('attempts are bounded: after the maximum, the request fails', async () => {
    const request = await accessRequest(await subject('Exhausted Subject'));
    await review(request.id, 'approve', request.version);
    await admin(
      "UPDATE app.sec_data_request SET status = 'processing', attempts = 3, lease_until = now() - interval '1 second' WHERE id = $1",
      [request.id],
    );
    await worker().runDataExports();
    expect(await get(request.id)).toMatchObject({
      status: 'failed',
      failure_code: 'attempts_exhausted',
    });
  });
});
