import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { generateKeyPair, SignJWT } from 'jose';
import { loadConfig } from '../../src/config/app-config.js';
import { uuidv7 } from '../../src/kernel/ids.js';
import { CredentialVerifier } from '../../src/modules/iam/public/index.js';
import { defineWorkflowAction } from '../../src/modules/workflow/public/index.js';
import { WorkerRuntime } from '../../src/platform/worker/worker-runtime.js';
import {
  AUDIENCE,
  call,
  provisionTenant,
  STAFF_ISSUER,
  startHarness,
  token,
  type Harness,
} from '../support/http-harness.js';

/**
 * Privileged-operation MFA (closure item A). The test issuers declare amr 'mfa'/'hwk' as their MFA
 * values; MFA assurance comes only from verified tokens of such an issuer.
 */
const urls = inject('hosDb');
let h: Harness;
let orgId: string;
const P1 = uuidv7();
const org = (id: string) => `/v1/organizations/${id}`;
const now = () => Math.floor(Date.now() / 1000);

defineWorkflowAction({
  name: 'test.privileged_action',
  permission: 'iam:user:manage',
  run: () => Promise.resolve({ done: true }),
});

beforeAll(async () => {
  h = await startHarness(urls, { IAM_MFA_MAX_AGE_SECONDS: '600' });
  ({ organizationId: orgId } = await provisionTenant(h, [P1], 'mfa-admin'));
});
afterAll(async () => {
  await h.close();
});

describe('MFA for privileged operations', () => {
  const privileged = () => `${org(orgId)}/users`; // POST needs iam:user:manage (privileged)
  const invite = (t: string) =>
    call<{ code: string }>(h, 'POST', privileged(), {
      token: t,
      body: { display_name: 'x', realm: 'hotel_employee' },
    });

  it('allows a privileged operation with verified, fresh MFA', async () => {
    expect((await invite(await token(h.staff, 'mfa-admin'))).status).toBe(201);
  });

  it('denies without MFA (lower assurance: password only), and records the denial with its reason', async () => {
    const result = await invite(await token(h.staff, 'mfa-admin', { mfa: false }));
    expect(result.status).toBe(403);
    expect(result.body.code).toBe('iam.mfa_required');
    const c = new pg.Client({ connectionString: urls.admin });
    await c.connect();
    try {
      const rows = await c.query<{ payload: { reason?: { after?: string } } }>(
        "SELECT payload FROM audit.audit_record WHERE organization_id = $1 AND action = 'iam.authorization.denied' ORDER BY sequence DESC LIMIT 1",
        [orgId],
      );
      expect(rows.rows[0]?.payload.reason?.after).toBe('mfa_missing');
    } finally {
      await c.end();
    }
  });

  it('denies when the amr claim is missing entirely', async () => {
    const t = await token(h.staff, 'mfa-admin', { claims: { amr: undefined } });
    expect((await invite(t)).status).toBe(403);
  });

  it('denies an expired authentication context (auth_time older than the policy)', async () => {
    const t = await token(h.staff, 'mfa-admin', { claims: { auth_time: now() - 3600 } });
    const result = await invite(t);
    expect(result.status).toBe(403);
    expect(result.body.code).toBe('iam.mfa_required');
  });

  it('ignores client-supplied MFA flags and unconfigured claim values', async () => {
    const t = await token(h.staff, 'mfa-admin', {
      mfa: false,
      claims: { amr: ['pwd', 'otp-sms-from-client'], mfa: true },
    });
    const result = await call<{ code: string }>(h, 'POST', privileged(), {
      token: t,
      body: { display_name: 'x', realm: 'hotel_employee' },
      headers: { 'X-MFA': 'true', 'X-Auth-Assurance': 'mfa' },
    });
    expect(result.status).toBe(403);
  });

  it('rejects forged MFA claims: a token signed by another key is unauthenticated', async () => {
    const { privateKey } = await generateKeyPair('ES256');
    const forged = await new SignJWT({ amr: ['mfa'], auth_time: now() })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setIssuer(STAFF_ISSUER)
      .setSubject('mfa-admin')
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    expect((await invite(forged)).status).toBe(401);
  });

  it('non-privileged operations do not require MFA', async () => {
    expect(
      (
        await call(h, 'GET', `${org(orgId)}/properties/${P1}/departments`, {
          token: await token(h.staff, 'mfa-admin', { mfa: false }),
        })
      ).status,
    ).toBe(200);
  });

  it('an issuer that declares no MFA values can never satisfy the policy', async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: urls.api,
      HOS_IDENTITY_ISSUERS: JSON.stringify([
        {
          issuer: STAFF_ISSUER,
          audience: AUDIENCE,
          realm: 'hotel_employee',
          jwks: { keys: [h.staff.publicJwk] },
        },
      ]),
    });
    expect(config.identity.issuers[0]?.mfa).toBeUndefined();
    const verified = await new CredentialVerifier(config.identity.issuers).verify(
      await token(h.staff, 'mfa-admin'),
    );
    expect(verified.mfa).toBe(false); // amr 'mfa' is ignored: the issuer never declared it
  });
});

describe('Delegated background work honours the initiator MFA state', () => {
  it('a privileged workflow action runs only when the initiator had MFA at start', async () => {
    const admin = await token(h.staff, 'mfa-admin');
    const definition = await call<{ id: string }>(h, 'POST', `${org(orgId)}/workflow-definitions`, {
      token: admin,
      body: {
        code: 'privileged_flow',
        name: 'Privileged',
        steps: [{ key: 'act', type: 'action', action: 'test.privileged_action' }],
      },
    });
    await call(h, 'POST', `${org(orgId)}/workflow-definitions/${definition.body.id}/publish`, {
      token: admin,
      headers: { 'if-match': '"1"' },
    });
    const withMfa = await call<{ id: string }>(h, 'POST', `${org(orgId)}/workflow-instances`, {
      token: admin,
      body: { definition_code: 'privileged_flow', property_id: P1 },
    });
    const withoutMfa = await call<{ id: string }>(h, 'POST', `${org(orgId)}/workflow-instances`, {
      token: await token(h.staff, 'mfa-admin', { mfa: false }),
      body: { definition_code: 'privileged_flow', property_id: P1 },
    });
    expect(withMfa.status).toBe(201);
    expect(withoutMfa.status).toBe(201); // starting is not privileged; the privileged action is checked when it runs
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
      for (let i = 0; i < 3; i += 1) await worker.tick();
    } finally {
      await worker.stop();
    }
    const state = async (id: string) =>
      (
        await call<{ instance: { state: string; last_error: string | null } }>(
          h,
          'GET',
          `${org(orgId)}/workflow-instances/${id}`,
          { token: admin },
        )
      ).body.instance;
    expect(await state(withMfa.body.id)).toMatchObject({ state: 'completed' });
    expect(await state(withoutMfa.body.id)).toMatchObject({
      state: 'failed',
      last_error: 'workflow.permission_denied',
    });
  });
});
