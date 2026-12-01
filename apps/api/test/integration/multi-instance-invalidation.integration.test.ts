import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { uuidv7 } from '../../src/kernel/ids.js';
import { PlatformServices } from '../../src/platform/platform-services.js';
import {
  call,
  provisionTenant,
  startHarness,
  token,
  type Harness,
} from '../support/http-harness.js';
import { sqlState } from '../support/kernel-fixtures.js';

/**
 * Cross-instance invalidation (CX-19; closure item C). Instances A and B are independent application
 * instances: separate HTTP servers, pools, caches and invalidation listeners, sharing only PostgreSQL
 * and the trusted issuers. Caches are long-lived (5 minutes), so B can only observe A's changes in time
 * through the durable feed.
 */
const urls = inject('hosDb');
const LONG_CACHE = {
  IAM_GRANTS_CACHE_TTL_MS: '300000',
  CONFIG_CACHE_TTL_MS: '300000',
  INVALIDATION_POLL_MS: '200',
  INVALIDATION_STALE_AFTER_MS: '3000',
};
let a: Harness;
let b: Harness;
let orgId: string;
let admin: string;
const P1 = uuidv7();
const org = (id: string) => `/v1/organizations/${id}`;

async function within<T>(
  ms: number,
  probe: () => Promise<T>,
  done: (value: T) => boolean,
): Promise<{ value: T; elapsedMs: number }> {
  const started = Date.now();
  for (;;) {
    const value = await probe();
    if (done(value) || Date.now() - started > ms) return { value, elapsedMs: Date.now() - started };
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  a = await startHarness(urls, { ...LONG_CACHE, INVALIDATION_DATABASE_URL: urls.invalidation });
  b = await startHarness(urls, { ...LONG_CACHE, INVALIDATION_DATABASE_URL: urls.invalidation }, a);
  ({ organizationId: orgId, adminToken: admin } = await provisionTenant(a, [P1], 'mi-admin'));
});
afterAll(async () => {
  await b.close();
  await a.close();
});

describe('Permission and configuration changes propagate across instances', () => {
  it('a role revocation on instance A stops access on instance B without waiting for cache expiry', async () => {
    const role = await call<{ id: string }>(a, 'POST', `${org(orgId)}/roles`, {
      token: admin,
      body: { code: 'reader', name: 'Reader', permissions: ['tenant:department:read'] },
    });
    const invited = await call<{ user: { id: string }; invitation: { token: string } }>(
      a,
      'POST',
      `${org(orgId)}/users`,
      { token: admin, body: { display_name: 'mi user', realm: 'hotel_employee' } },
    );
    const userToken = await token(a.staff, 'mi-user');
    await call(a, 'POST', `${org(orgId)}/invitations/accept`, {
      token: userToken,
      body: { token: invited.body.invitation.token },
    });
    const assignment = await call<{ id: string; version: number }>(
      a,
      'POST',
      `${org(orgId)}/role-assignments`,
      {
        token: admin,
        body: { user_id: invited.body.user.id, role_id: role.body.id, scope_property_id: P1 },
      },
    );
    // B grants access and caches the evaluation (the cache lives 5 minutes).
    const path = `${org(orgId)}/properties/${P1}/departments`;
    expect(
      (
        await within(
          3000,
          () => call(b, 'GET', path, { token: userToken }),
          (r) => r.status === 200,
        )
      ).value.status,
    ).toBe(200);
    expect(b.app.get(PlatformServices).cacheUsable()).toBe(true);

    const revoked = await call(
      a,
      'POST',
      `${org(orgId)}/role-assignments/${assignment.body.id}/revoke`,
      { token: admin, headers: { 'if-match': '"1"' } },
    );
    expect(revoked.status).toBe(200);
    const result = await within(
      3000,
      () => call(b, 'GET', path, { token: userToken }),
      (r) => r.status === 404,
    );
    expect(result.value.status).toBe(404);
    expect(result.elapsedMs).toBeLessThan(3000);
    expect(
      b.app
        .get(PlatformServices)
        .metrics.counterValue('hos_cache_invalidations_applied_total', { cache: 'iam_grants' }),
    ).toBeGreaterThan(0);
  });

  it('a configuration change on instance A is served by instance B', async () => {
    type Config = { settings: Record<string, { value: unknown }> };
    const read = () => call<Config>(b, 'GET', `${org(orgId)}/configuration`, { token: admin });
    expect((await read()).body.settings['localization.default_language']?.value).toBe('en');
    await call(a, 'PUT', `${org(orgId)}/configuration/localization.default_language`, {
      token: admin,
      body: { value: 'de', reason: 'Group standard' },
    });
    const result = await within(
      3000,
      read,
      (r) => r.body.settings['localization.default_language']?.value === 'de',
    );
    expect(result.value.body.settings['localization.default_language']?.value).toBe('de');
  });

  it('duplicate and out-of-order feed rows are harmless', async () => {
    const c = new pg.Client({ connectionString: urls.admin });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('hos.organization_id', $1, true), set_config('hos.property_scope', 'all', true), set_config('hos.property_ids', '{}', true)`,
        [orgId],
      );
      for (let i = 0; i < 3; i += 1) {
        await c.query(
          "INSERT INTO eventing.cache_invalidation (id, organization_id, cache, cache_key, created_at) VALUES ($1, $2, 'iam_grants', '*', clock_timestamp() - interval '10 seconds')",
          [uuidv7(), orgId],
        );
      }
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
    await new Promise((r) => setTimeout(r, 600));
    // The admin keeps access (invalidation only drops cache entries; it never grants or denies).
    expect((await call(b, 'GET', `${org(orgId)}/users`, { token: admin })).status).toBe(200);
  });

  it('without a working feed, an instance bypasses its caches (bounded fallback): revocation applies immediately', async () => {
    const broken = new URL(urls.invalidation);
    broken.pathname = '/no_such_database';
    const c = await startHarness(
      urls,
      { ...LONG_CACHE, INVALIDATION_DATABASE_URL: broken.toString() },
      a,
    );
    try {
      expect(c.app.get(PlatformServices).cacheUsable()).toBe(false);
      const role = await call<{ id: string }>(a, 'POST', `${org(orgId)}/roles`, {
        token: admin,
        body: { code: 'reader2', name: 'Reader 2', permissions: ['tenant:department:read'] },
      });
      const invited = await call<{ user: { id: string }; invitation: { token: string } }>(
        a,
        'POST',
        `${org(orgId)}/users`,
        { token: admin, body: { display_name: 'fallback user', realm: 'hotel_employee' } },
      );
      const userToken = await token(a.staff, 'mi-fallback');
      await call(a, 'POST', `${org(orgId)}/invitations/accept`, {
        token: userToken,
        body: { token: invited.body.invitation.token },
      });
      const assignment = await call<{ id: string }>(a, 'POST', `${org(orgId)}/role-assignments`, {
        token: admin,
        body: { user_id: invited.body.user.id, role_id: role.body.id, scope_property_id: P1 },
      });
      const path = `${org(orgId)}/properties/${P1}/departments`;
      expect((await call(c, 'GET', path, { token: userToken })).status).toBe(200);
      await call(a, 'POST', `${org(orgId)}/role-assignments/${assignment.body.id}/revoke`, {
        token: admin,
        headers: { 'if-match': '"1"' },
      });
      expect((await call(c, 'GET', path, { token: userToken })).status).toBe(404);
      expect(
        c.app
          .get(PlatformServices)
          .metrics.counterValue('hos_cache_invalidation_feed_failures_total'),
      ).toBeGreaterThan(0);
    } finally {
      await c.close();
    }
  });

  it('the feed reader sees invalidation keys only: no tenant data, no writes', async () => {
    const c = new pg.Client({ connectionString: urls.invalidation });
    await c.connect();
    try {
      expect(await sqlState(c.query('SELECT id FROM app.tenant_department'))).toBe('42501');
      expect(await sqlState(c.query('SELECT display_name FROM app.iam_user'))).toBe('42501');
      expect(
        await sqlState(
          c.query(
            "INSERT INTO eventing.cache_invalidation (id, organization_id, cache, cache_key) VALUES ($1, $1, 'iam_grants', '*')",
            [uuidv7()],
          ),
        ),
      ).toBe('42501');
      expect(await sqlState(c.query('SELECT id FROM eventing.cache_invalidation'))).toBe('42501'); // only the listed columns
      const rows = await c.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM eventing.cache_invalidation WHERE organization_id = $1',
        [orgId],
      );
      expect(rows.rows[0]?.n).toBeGreaterThan(0);
    } finally {
      await c.end();
    }
  });
});
