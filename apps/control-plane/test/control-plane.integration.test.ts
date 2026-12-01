import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { exportJWK, generateKeyPair, jwtVerify, SignJWT, createLocalJWKSet } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ControlPlaneModule } from '../src/app.module.js';
import { loadConfig } from '../src/config.js';
import { createPool, migrate, transaction } from '../src/infrastructure/database.js';

/**
 * Control Plane against a real, throwaway PostgreSQL database (HOS_TEST_ADMIN_URL) and a stand-in
 * cell that verifies every provisioning token (signature, issuer, subject, audience). Skipped
 * without a test cluster.
 */
const ADMIN_URL = process.env.HOS_TEST_ADMIN_URL ?? '';
const database = `hos_cp_it_${randomBytes(4).toString('hex')}`;
const withDb = (url: string, user: string) => {
  const u = new URL(url);
  u.username = user;
  u.pathname = `/${database}`;
  return u.toString();
};

let app: INestApplication;
let base: string;
let cell: Server;
let cellMode: 'ok' | 'fail' = 'ok';
const cellCalls: { path: string; body: unknown; claims: Record<string, unknown> }[] = [];
let pool: pg.Pool;
let operatorKey: CryptoKey;
let dir: string;

async function admin(sql: string, url = ADMIN_URL) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await c.query(sql);
  } finally {
    await c.end();
  }
}

const token = async (subject: string, amr = ['pwd', 'mfa'], authTimeOffsetSeconds = 0) =>
  new SignJWT({ amr, auth_time: Math.floor(Date.now() / 1000) + authTimeOffsetSeconds })
    .setProtectedHeader({ alg: 'ES256', kid: 'op' })
    .setIssuer('https://idp.test/operators')
    .setAudience('hos-control-plane-test')
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(operatorKey);

/** The response shapes these tests read (all optional: each route returns a subset). */
interface Body {
  code?: string;
  subject?: string;
  status?: string;
  organization: { id: string; provisioning_status: string; last_error: string | null };
  first_administrator_invitation: { token: string } | null;
  property: { id: string; lifecycle_status: string };
  provisioning_requests: { outcome: string }[];
  data: { action: string }[];
  verification: { valid: boolean };
}

const call = async (method: string, path: string, subject: string | null, body?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(subject !== null ? { authorization: `Bearer ${await token(subject)}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: (await response.json()) as Body };
};

describe.skipIf(ADMIN_URL === '')('Control Plane registry and provisioning', () => {
  beforeAll(async () => {
    for (const role of ['hos_cp_owner', 'hos_cp_app']) {
      const exists = await admin(`SELECT 1 FROM pg_roles WHERE rolname = '${role}'`);
      if (exists.rowCount === 0) await admin(`CREATE ROLE ${role} LOGIN`);
    }
    await admin(`CREATE DATABASE ${database} OWNER hos_cp_owner`);
    await admin(`GRANT CONNECT ON DATABASE ${database} TO hos_cp_app`);
    await migrate(withDb(ADMIN_URL, 'hos_cp_owner'));

    const operator = await generateKeyPair('ES256');
    operatorKey = operator.privateKey;
    const provisioning = await generateKeyPair('ES256', { extractable: true });
    const provisioningPublic = { ...(await exportJWK(provisioning.publicKey)), kid: 'cp' };
    dir = mkdtempSync(join(tmpdir(), 'hos-cp-'));
    const keyFile = join(dir, 'key.json');
    writeFileSync(
      keyFile,
      JSON.stringify({ kid: 'cp', privateJwk: await exportJWK(provisioning.privateKey) }),
    );

    const cellKeys = createLocalJWKSet({ keys: [provisioningPublic] });
    cell = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        void jwtVerify((req.headers.authorization ?? '').slice(7), cellKeys, {
          issuer: 'urn:hos:control-plane:test',
          subject: 'control-plane-provisioning',
          audience: 'hos-cell-test',
        }).then(
          ({ payload }) => {
            cellCalls.push({ path: req.url ?? '', body: JSON.parse(raw), claims: payload });
            if (cellMode === 'fail') {
              res
                .writeHead(503, { 'content-type': 'application/json' })
                .end(JSON.stringify({ code: 'unavailable' }));
              return;
            }
            const isOrg = /^\/v1\/provisioning\/organizations\/[^/]+$/.test(req.url ?? '');
            res.writeHead(201, { 'content-type': 'application/json' }).end(
              JSON.stringify(
                isOrg
                  ? {
                      first_administrator_invitation: {
                        token: 'invite-token',
                        expires_at: '2026-12-01T00:00:00Z',
                      },
                    }
                  : {},
              ),
            );
          },
          () => res.writeHead(401).end('{}'),
        );
      });
    });
    await new Promise<void>((r) => cell.listen(0, '127.0.0.1', r));
    const cellPort = (cell.address() as AddressInfo).port;

    const config = loadConfig({
      NODE_ENV: 'test',
      CP_DATABASE_URL: withDb(ADMIN_URL, 'hos_cp_app'),
      CP_OPERATOR_ISSUER: 'https://idp.test/operators',
      CP_OPERATOR_AUDIENCE: 'hos-control-plane-test',
      CP_OPERATOR_JWKS: JSON.stringify({
        keys: [{ ...(await exportJWK(operator.publicKey)), kid: 'op' }],
      }),
      CP_OPERATOR_MFA_AMR: 'mfa',
      CP_PROVISIONING_ISSUER: 'urn:hos:control-plane:test',
      CP_PROVISIONING_SUBJECT: 'control-plane-provisioning',
      CP_PROVISIONING_KEY_FILE: keyFile,
      CP_CELLS: JSON.stringify([
        { id: 'test-cell', url: `http://127.0.0.1:${cellPort}`, audience: 'hos-cell-test' },
      ]),
    });
    pool = createPool(config.databaseUrl, 'hos-cp-test');
    app = await NestFactory.create(
      ControlPlaneModule.forRoot(config, (work) => transaction(pool, work)),
      { logger: false },
    );
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${((app.getHttpServer() as Server).address() as AddressInfo).port}`;
    await pool.query(
      `INSERT INTO cp.operator_grant (subject, display_name, permissions, status, created_by, updated_by) VALUES
        ('admin', 'Admin', ARRAY['cp:customer:read','cp:customer:manage','cp:property:provision','cp:operator:manage','cp:audit:read'], 'active', 't', 't'),
        ('viewer', 'Viewer', ARRAY['cp:customer:read'], 'active', 't', 't')`,
    );
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await new Promise((r) => cell?.close(r));
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    await admin(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => undefined);
  });

  it('requires a verified operator with MFA, an active grant and the route permission', async () => {
    expect((await call('GET', '/v1/organizations', null)).status).toBe(401);
    expect((await call('GET', '/v1/organizations', 'stranger')).body.code).toBe(
      'no_operator_access',
    );
    expect((await call('GET', '/v1/organizations', 'viewer')).status).toBe(200);
    expect(
      (
        await call('POST', '/v1/organizations', 'viewer', {
          display_name: 'X',
          first_administrator_name: 'Y',
        })
      ).body.code,
    ).toBe('permission_missing');
    const noMfa = await fetch(`${base}/v1/me`, {
      headers: { authorization: `Bearer ${await token('admin', ['pwd'])}` },
    });
    expect(noMfa.status).toBe(403);
    // A future authentication time can't make MFA look fresh.
    const future = await fetch(`${base}/v1/me`, {
      headers: { authorization: `Bearer ${await token('admin', ['pwd', 'mfa'], 3600)}` },
    });
    expect(future.status).toBe(403);
  });

  it('provisions an organization and a property in the cell, returning the invitation once', async () => {
    const created = await call('POST', '/v1/organizations', 'admin', {
      display_name: 'Harbour',
      first_administrator_name: 'Asha',
    });
    expect(created.status).toBe(201);
    expect(created.body.organization.provisioning_status).toBe('provisioned');
    expect(created.body.first_administrator_invitation?.token).toBe('invite-token');
    const orgId = created.body.organization.id;
    expect(cellCalls.at(-1)).toMatchObject({
      path: `/v1/provisioning/organizations/${orgId}`,
      body: { display_name: 'Harbour', first_administrator: { display_name: 'Asha' } },
      claims: { aud: 'hos-cell-test', sub: 'control-plane-provisioning' },
    });
    // The invitation token is never stored by the Control Plane.
    const stored = await pool.query(
      'SELECT row_to_json(o)::text AS t FROM cp.customer_organization o',
    );
    expect(stored.rows.map((r: { t: string }) => r.t).join()).not.toContain('invite-token');

    const property = await call('POST', `/v1/organizations/${orgId}/properties`, 'admin', {
      display_name: 'Harbour View',
      country_code: 'IN',
      configuration: { 'localization.currency': 'INR' },
    });
    expect(property.body.property).toMatchObject({
      lifecycle_status: 'active',
      applied_config_version: 1,
      configuration_in_sync: true,
    });
    const paths = cellCalls.slice(-2).map((c) => c.path);
    expect(paths[0]).toMatch(/\/properties\/[^/]+$/);
    expect(paths[1]).toMatch(/\/configuration-snapshot$/);

    const id = property.body.property.id;
    const inactive = await call('PATCH', `/v1/properties/${id}/status`, 'admin', {
      status: 'inactive',
    });
    expect(inactive.body.property.lifecycle_status).toBe('inactive');
    expect(cellCalls.at(-1)?.body).toMatchObject({ status: 'inactive' });
  });

  it('records a cell failure, and a retry provisions idempotently', async () => {
    cellMode = 'fail';
    const created = await call('POST', '/v1/organizations', 'admin', {
      display_name: 'Lagoon',
      first_administrator_name: 'Ravi',
    });
    expect(created.body.organization).toMatchObject({
      provisioning_status: 'failed',
      last_error: 'cell.unavailable',
    });
    expect(created.body.first_administrator_invitation).toBeNull();
    cellMode = 'ok';
    const retried = await call(
      'POST',
      `/v1/organizations/${created.body.organization.id}/provision`,
      'admin',
    );
    expect(retried.body.organization.provisioning_status).toBe('provisioned');
    const detail = await call('GET', `/v1/organizations/${created.body.organization.id}`, 'viewer');
    expect(detail.body.provisioning_requests.map((r: { outcome: string }) => r.outcome)).toEqual([
      'succeeded',
      'failed',
    ]);
  });

  it('keeps an append-only, verifiable audit chain', async () => {
    const audit = await call('GET', '/v1/audit', 'admin');
    expect(audit.body.verification.valid).toBe(true);
    expect(audit.body.data.map((r: { action: string }) => r.action)).toContain(
      'cp.customer.provisioned',
    );
    // The application role has no UPDATE or DELETE privilege on the audit records at all...
    await expect(pool.query("UPDATE cp.audit_record SET action = 'cp.tampered'")).rejects.toThrow(
      /permission denied/,
    );
    await expect(pool.query('DELETE FROM cp.audit_record')).rejects.toThrow(/permission denied/);
    // ...and even the schema owner is stopped by the append-only trigger.
    await expect(
      admin("UPDATE cp.audit_record SET action = 'cp.tampered'", withDb(ADMIN_URL, 'hos_cp_owner')),
    ).rejects.toThrow(/append-only/);
  });

  it("manages operator access and refuses removing one's own access", async () => {
    const granted = await call('PUT', '/v1/operators/new.operator', 'admin', {
      display_name: 'New Operator',
      permissions: ['cp:customer:read'],
    });
    expect(granted.body).toMatchObject({ subject: 'new.operator', status: 'active' });
    expect((await call('GET', '/v1/organizations', 'new.operator')).status).toBe(200);
    await call('PUT', '/v1/operators/new.operator', 'admin', {
      display_name: 'New Operator',
      permissions: [],
      status: 'revoked',
    });
    expect((await call('GET', '/v1/organizations', 'new.operator')).body.code).toBe(
      'no_operator_access',
    );
    expect(
      (
        await call('PUT', '/v1/operators/admin', 'admin', {
          display_name: 'Admin',
          permissions: [],
          status: 'revoked',
        })
      ).body.code,
    ).toBe('cannot_remove_own_operator_access');
  });
});
