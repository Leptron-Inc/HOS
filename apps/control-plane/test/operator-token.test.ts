import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ControlPlaneConfig } from '../src/config.js';
import { verifyOperatorToken } from '../src/http/operator-token.js';

/**
 * Operator token checks, with locally signed tokens shaped like an OAuth provider's access tokens
 * that name the client in `client_id` (for example Cognito). Not real provider tokens.
 */
const ISSUER = 'https://idp.test/operators';
let key: CryptoKey;
let keys: ReturnType<typeof createLocalJWKSet>;
const now = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  keys = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k', alg: 'RS256' }],
  });
});

const operator = (
  over: Partial<ControlPlaneConfig['operator']> = {},
): ControlPlaneConfig['operator'] => ({
  issuer: ISSUER,
  audience: 'cp-client',
  jwks: null,
  jwksUrl: null,
  mfaAmr: ['mfa'],
  mfaMaxAgeSeconds: 3600,
  audienceClaim: 'client_id',
  requiredClaims: { token_use: 'access' },
  ...over,
});

const sign = (claims: Record<string, unknown>) =>
  new SignJWT({ amr: ['pwd', 'otp', 'mfa'], auth_time: now(), ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k' })
    .setIssuer(ISSUER)
    .setSubject('ops-1')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);

describe('operator token verification', () => {
  it('accepts an access token for the configured client with fresh MFA', async () => {
    await expect(
      verifyOperatorToken(
        await sign({ client_id: 'cp-client', token_use: 'access' }),
        keys,
        operator(),
      ),
    ).resolves.toEqual({ subject: 'ops-1' });
  });

  it('refuses an ID token, another client and a missing client_id', async () => {
    for (const claims of [
      { aud: 'cp-client', token_use: 'id' },
      { client_id: 'cp-client', token_use: 'id' },
      { client_id: 'other', token_use: 'access' },
      { token_use: 'access' },
    ]) {
      await expect(verifyOperatorToken(await sign(claims), keys, operator())).rejects.toMatchObject(
        {
          failure: 'unauthenticated',
        },
      );
    }
  });

  it('requires MFA, fresh and not in the future', async () => {
    const base = { client_id: 'cp-client', token_use: 'access' };
    for (const claims of [
      { ...base, amr: ['pwd'] },
      { ...base, auth_time: now() - 7200 },
      { ...base, auth_time: now() + 3600 },
    ]) {
      await expect(verifyOperatorToken(await sign(claims), keys, operator())).rejects.toMatchObject(
        {
          failure: 'mfa_required',
        },
      );
    }
  });

  it('by default checks aud, not client_id', async () => {
    const plain = operator({ audienceClaim: 'aud', requiredClaims: {} });
    await expect(
      verifyOperatorToken(await sign({ aud: 'cp-client' }), keys, plain),
    ).resolves.toEqual({ subject: 'ops-1' });
    await expect(
      verifyOperatorToken(await sign({ client_id: 'cp-client' }), keys, plain),
    ).rejects.toMatchObject({ failure: 'unauthenticated' });
  });
});
