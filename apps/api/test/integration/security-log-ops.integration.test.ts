import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { uuidv7 } from '../../src/kernel/ids.js';
import { PlatformServices as PlatformServicesToken } from '../../src/platform/platform-services.js';
import {
  call,
  createIssuer,
  lastSecuritySequence,
  provisionTenant,
  securityEvents,
  startHarness,
  token,
  type Harness,
  type Issuer,
} from '../support/http-harness.js';

/**
 * Security-log operations interface (closure item D; module map §7.2). Two independent API
 * instances share the cell database; the security-operations issuer is separate from every tenant
 * issuer. Reads use hos_seclog_reader; denials and reads are checked through hos_monitor.
 */
const urls = inject('hosDb');
const OPS_ISSUER = 'https://idp.test/security-ops';
const OPS_AUDIENCE = 'hos-cell-test-security-ops';
const READ = 'security_log:read';
const FIDELITY = 'security_log:fidelity';
const UNREDACTED = 'security_log:read_unredacted';

let ops: Issuer;
let a: Harness;
let b: Harness;
let orgId: string;

const opsEnv = (issuer: Issuer, extra: Record<string, string> = {}) => ({
  HOS_SECURITY_OPS_ISSUER: JSON.stringify({
    issuer: issuer.issuer,
    audience: OPS_AUDIENCE,
    jwks: { keys: [issuer.publicJwk] },
    mfa: { amr: ['mfa'] },
  }),
  SECLOG_READER_DATABASE_URL: urls.seclogReader,
  SECLOG_FIDELITY_REFRESH_MS: '100',
  SECURITY_OPS_MAX_GRANT_SECONDS: '900',
  IAM_MFA_MAX_AGE_SECONDS: '600',
  ...extra,
});

const opsToken = (
  scopes: readonly string[],
  options: { mfa?: boolean; authTime?: number; expiresIn?: string; subject?: string } = {},
) =>
  token(ops, options.subject ?? 'analyst-1', {
    audience: OPS_AUDIENCE,
    ...(options.mfa !== undefined ? { mfa: options.mfa } : {}),
    ...(options.expiresIn !== undefined ? { expiresIn: options.expiresIn } : {}),
    claims: {
      scope: scopes.join(' '),
      ...(options.authTime !== undefined ? { auth_time: options.authTime } : {}),
    },
  });

async function sql<T extends pg.QueryResultRow>(url: string, text: string, values: unknown[] = []) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(text, values)).rows;
  } finally {
    await client.end();
  }
}

const individualDenials = async (claimed: string) =>
  Number(
    (
      await sql<{ n: string }>(
        urls.monitor,
        `SELECT count(*) AS n FROM audit.security_event
          WHERE claimed_tenant_id_untrusted = $1 AND outcome = 'authn_failed' AND record_type = 'individual'`,
        [claimed],
      )
    )[0]?.n ?? 0,
  );

const until = async (check: () => Promise<boolean>, ms = 3_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('condition not reached');
};

beforeAll(async () => {
  ops = await createIssuer(OPS_ISSUER, 'machine');
  a = await startHarness(urls, opsEnv(ops));
  b = await startHarness(urls, opsEnv(ops), a);
  ({ organizationId: orgId } = await provisionTenant(a, [uuidv7()], 'seclog-tenant-admin'));
});
afterAll(async () => {
  await b?.close();
  await a?.close();
});

describe('access control for the security-log operations interface', () => {
  it('rejects missing credentials and every tenant credential; ops grants never reach tenant routes', async () => {
    expect((await call(a, 'GET', '/v1/security-log/events')).status).toBe(401);
    const staff = await token(a.staff, 'seclog-tenant-admin');
    expect((await call(a, 'GET', '/v1/security-log/events', { token: staff })).status).toBe(401);
    const machine = await token(a.machines, 'control-plane-provisioning');
    expect((await call(a, 'GET', '/v1/security-log/events', { token: machine })).status).toBe(401);
    const grant = await opsToken([READ, FIDELITY, UNREDACTED]);
    expect(
      (await call(a, 'GET', `/v1/organizations/${orgId}/users`, { token: grant })).status,
    ).toBe(401);
  });

  it('requires the route scope, a bounded grant lifetime and fresh verified MFA; each denial is logged', async () => {
    const before = await lastSecuritySequence(urls.monitor);
    const noScope = await call(a, 'GET', '/v1/security-log/events', { token: await opsToken([]) });
    expect(noScope.status).toBe(403);
    const noMfa = await call<{ type: string }>(a, 'GET', '/v1/security-log/events', {
      token: await opsToken([READ], { mfa: false }),
    });
    expect(noMfa.status).toBe(403);
    expect(noMfa.body.type).toBe('urn:hos:problem:iam.mfa_required');
    const stale = await call(a, 'GET', '/v1/security-log/events', {
      token: await opsToken([READ], { authTime: Math.floor(Date.now() / 1000) - 3_600 }),
    });
    expect(stale.status).toBe(403);
    const longGrant = await call(a, 'GET', '/v1/security-log/events', {
      token: await opsToken([READ], { expiresIn: '2h' }),
    });
    expect(longGrant.status).toBe(403);
    const readOnly = await call(a, 'POST', '/v1/security-log/fidelity-rules', {
      token: await opsToken([READ]),
      body: { route_template: '/v1/x', duration_seconds: 60 },
    });
    expect(readOnly.status).toBe(403);
    const clientFlag = await call(a, 'GET', '/v1/security-log/events', {
      token: await opsToken([READ], { mfa: false }),
      headers: { 'X-MFA': 'true' },
    });
    expect(clientFlag.status).toBe(403);

    const reasons = (await securityEvents(urls.monitor, before))
      .filter((e) => e.outcome === 'authz_denied')
      .map((e) => e.reason);
    expect(reasons).toEqual([
      'security_ops_scope_missing',
      'mfa_required',
      'mfa_required',
      'grant_lifetime_exceeded',
      'security_ops_scope_missing',
      'mfa_required',
    ]);
    const denials = (await securityEvents(urls.monitor, before)).filter(
      (e) => e.outcome === 'authz_denied',
    );
    expect(denials.every((e) => e.actor_id !== null && e.actor_realm === 'machine')).toBe(true);
    expect(denials.every((e) => e.record_type === 'individual')).toBe(true); // verified actor: never aggregated
  });

  it('is unavailable (404) on an instance without the interface configured', async () => {
    const plain = await startHarness(urls, {}, a);
    try {
      const result = await call(plain, 'GET', '/v1/security-log/events', {
        token: await opsToken([READ]),
      });
      expect(result.status).toBe(404);
    } finally {
      await plain.close();
    }
  });
});

describe('reading the log', () => {
  it('pages by sequence, redacts by default, filters, and records every read before returning data', async () => {
    // Some denials to read: unauthenticated requests on instance B.
    for (let i = 0; i < 3; i += 1) {
      await call(b, 'GET', `/v1/organizations/${uuidv7()}/users`);
    }
    const before = await lastSecuritySequence(urls.monitor);
    const grant = await opsToken([READ]);
    const first = await call<{
      data: {
        sequence: number;
        source_address: string | null;
        source_address_redacted: boolean;
        client_correlation_untrusted: string | null;
        outcome: string;
      }[];
      next_after_sequence: number | null;
    }>(a, 'GET', '/v1/security-log/events?limit=2', { token: grant });
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(2);
    expect(first.body.next_after_sequence).toBe(first.body.data[1]?.sequence);
    const second = await call<{ data: { sequence: number }[] }>(
      a,
      'GET',
      `/v1/security-log/events?limit=2&after_sequence=${first.body.next_after_sequence}`,
      { token: grant },
    );
    expect(second.body.data[0]?.sequence).toBeGreaterThan(first.body.next_after_sequence ?? 0);

    const all = await call<{
      data: {
        outcome: string;
        source_address: string | null;
        source_address_redacted: boolean;
        client_correlation_untrusted: string | null;
      }[];
    }>(a, 'GET', '/v1/security-log/events?limit=500&outcome=authn_failed', { token: grant });
    expect(all.body.data.length).toBeGreaterThan(0);
    expect(all.body.data.every((e) => e.outcome === 'authn_failed')).toBe(true);
    const withAddress = all.body.data.filter((e) => e.source_address !== null);
    expect(withAddress.length).toBeGreaterThan(0);
    expect(
      withAddress.every(
        (e) => e.source_address_redacted && /\/(24|48)$/.test(e.source_address ?? ''),
      ),
    ).toBe(true);
    expect(all.body.data.every((e) => e.client_correlation_untrusted === null)).toBe(true);

    const unredacted = await call<{
      data: { source_address: string | null; source_address_redacted: boolean }[];
    }>(a, 'GET', '/v1/security-log/events?limit=500&outcome=authn_failed', {
      token: await opsToken([READ, UNREDACTED]),
    });
    const raw = unredacted.body.data.filter((e) => e.source_address !== null);
    expect(
      raw.every((e) => !e.source_address_redacted && !(e.source_address ?? '').includes('/')),
    ).toBe(true);

    // Four reads above, each recorded (with the reader's verified actor) before its data was returned.
    const reads = (await securityEvents(urls.monitor, before)).filter(
      (e) => e.outcome === 'log_access',
    );
    expect(reads).toHaveLength(4);
    expect(
      reads.every(
        (e) =>
          e.reason === 'events_read' &&
          e.actor_id !== null &&
          e.route_template === '/v1/security-log/events',
      ),
    ).toBe(true);

    expect(
      (await call(a, 'GET', '/v1/security-log/events?limit=abc', { token: grant })).status,
    ).toBe(400);
    expect(
      (await call(a, 'GET', '/v1/security-log/events?unknown=1', { token: grant })).status,
    ).toBe(400);
  });

  it('verifies the hash chain, and the reads themselves stay on the chain', async () => {
    const result = await call<{ valid: boolean; records: number; head_sequence: number }>(
      a,
      'GET',
      '/v1/security-log/verification',
      { token: await opsToken([READ]) },
    );
    expect(result.status).toBe(200);
    expect(result.body.valid).toBe(true);
    expect(result.body.records).toBe(result.body.head_sequence);
  });

  it('refuses the read (503) when the access record cannot be written', async () => {
    // A real write failure: this instance's security-log writer connects as a role without INSERT.
    const broken = await startHarness(
      urls,
      { ...opsEnv(ops), SECLOG_DATABASE_URL: urls.seclogReader },
      a,
    );
    try {
      const result = await call<{ data?: unknown }>(broken, 'GET', '/v1/security-log/events', {
        token: await opsToken([READ]),
      });
      expect(result.status).toBe(503);
      expect(result.body.data).toBeUndefined();
    } finally {
      await broken.close();
    }
  });
});

describe('full-fidelity mode', () => {
  it('a rule enabled on one instance applies on another; on and off are recorded', async () => {
    const claimed = uuidv7();
    const flood = async (n: number) => {
      for (let i = 0; i < n; i += 1) await call(b, 'GET', `/v1/organizations/${claimed}/users`);
    };
    // Without a rule: one first-occurrence record, later identical denials aggregated.
    await flood(3);
    expect(await individualDenials(claimed)).toBe(1);

    const before = await lastSecuritySequence(urls.monitor);
    const grant = await opsToken([READ, FIDELITY]);
    const enabled = await call<{ id: string; enabled_until: string }>(
      a,
      'POST',
      '/v1/security-log/fidelity-rules',
      {
        token: grant,
        body: { claimed_tenant_id: claimed, duration_seconds: 600 },
      },
    );
    expect(enabled.status).toBe(201);
    const b2 = b.app.get(PlatformServicesToken);
    await until(() =>
      Promise.resolve(b2.securityLog.activeFidelityRules().some((r) => r.id === enabled.body.id)),
    );
    await flood(3);
    expect(await individualDenials(claimed)).toBe(4); // every matching denial recorded individually

    const disabled = await call(
      a,
      'POST',
      `/v1/security-log/fidelity-rules/${enabled.body.id}/disable`,
      { token: grant },
    );
    expect(disabled.status).toBe(200);
    expect(
      (
        await call(a, 'POST', `/v1/security-log/fidelity-rules/${enabled.body.id}/disable`, {
          token: grant,
        })
      ).status,
    ).toBe(404);
    await until(() =>
      Promise.resolve(!b2.securityLog.activeFidelityRules().some((r) => r.id === enabled.body.id)),
    );
    await flood(3);
    expect(await individualDenials(claimed)).toBe(4); // aggregated again

    const changes = (await securityEvents(urls.monitor, before)).filter(
      (e) => e.outcome === 'fidelity_mode',
    );
    expect(changes.map((e) => e.reason)).toEqual(['enabled', 'disabled']);
    expect(
      changes.every(
        (e) =>
          e.record_type === 'mode_change' &&
          e.claimed_tenant_id_untrusted === claimed &&
          e.actor_id !== null,
      ),
    ).toBe(true);

    const rules = await call<{
      data: { id: string; active: boolean; disabled_at: string | null }[];
    }>(a, 'GET', '/v1/security-log/fidelity-rules', { token: grant });
    expect(rules.body.data.find((r) => r.id === enabled.body.id)).toMatchObject({ active: false });
  });

  it('rejects rules without a scope or beyond 24 hours', async () => {
    const grant = await opsToken([FIDELITY]);
    expect(
      (
        await call(a, 'POST', '/v1/security-log/fidelity-rules', {
          token: grant,
          body: { duration_seconds: 600 },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(a, 'POST', '/v1/security-log/fidelity-rules', {
          token: grant,
          body: { route_template: '/v1/x', duration_seconds: 86_401 },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(a, 'POST', '/v1/security-log/fidelity-rules', {
          token: grant,
          body: { source_address: 'not-an-ip', duration_seconds: 600 },
        })
      ).status,
    ).toBe(400);
  });
});

describe('immutability and least privilege', () => {
  it('the reader role can only read the log; it cannot change or add records, or read tenant data', async () => {
    const attempts = [
      'UPDATE audit.security_event SET reason = $$x$$',
      'DELETE FROM audit.security_event',
      `INSERT INTO audit.security_fidelity_rule (id, route_template, enabled_until, enabled_by)
         VALUES (gen_random_uuid(), '/x', now() + interval '1 hour', gen_random_uuid())`,
      'UPDATE audit.security_chain_head SET last_sequence = 0',
      'SELECT count(*) FROM app.tenant_organization',
    ];
    for (const statement of attempts) {
      await expect(sql(urls.seclogReader, statement)).rejects.toThrow(/permission denied/);
    }
  });

  it('the writer role still cannot read the log, and a disabled rule cannot be changed again', async () => {
    await expect(sql(urls.seclog, 'SELECT count(*) FROM audit.security_event')).rejects.toThrow(
      /permission denied/,
    );
    const disabled = await sql<{ id: string }>(
      urls.seclog,
      'SELECT id FROM audit.security_fidelity_rule WHERE disabled_at IS NOT NULL LIMIT 1',
    );
    expect(disabled.length).toBe(1);
    await expect(
      sql(
        urls.seclog,
        'UPDATE audit.security_fidelity_rule SET disabled_at = NULL, disabled_by = NULL WHERE id = $1',
        [disabled[0]?.id],
      ),
    ).rejects.toThrow(/immutable/);
    await expect(sql(urls.seclog, 'DELETE FROM audit.security_fidelity_rule')).rejects.toThrow(
      /permission denied/,
    );
  });
});
