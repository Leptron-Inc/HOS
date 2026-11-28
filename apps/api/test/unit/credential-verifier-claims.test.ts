import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { ConfigValidationError, loadConfig } from '../../src/config/app-config.js';
import {
  CredentialVerifier,
  type TrustedIssuer,
} from '../../src/modules/iam/credential-verifier.js';
import { mfaFailure } from '../../src/modules/iam/public/mfa-policy.js';

/**
 * Per-issuer claim checks (audience claim, required claim values), exercised with tokens SHAPED
 * like Amazon Cognito user-pool tokens as documented (RS256, access tokens carry `client_id` and
 * `token_use`, `amr`/`acr`, and an `auth_time` that refresh does not reset). These are locally
 * signed simulations, not Cognito tokens: real Cognito behaviour is unverified until tested
 * against a user pool (D-021, D-025).
 */
const ISSUER = 'https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_TEST';
const CLIENT = 'test-app-client';
let privateKey: CryptoKey;
let publicJwk: Record<string, unknown>;
const now = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
});

const cognitoIssuer = (overrides: Partial<TrustedIssuer> = {}): TrustedIssuer => ({
  issuer: ISSUER,
  audience: CLIENT,
  realm: 'hotel_employee',
  jwks: { keys: [publicJwk] },
  audienceClaim: 'client_id',
  requiredClaims: { token_use: 'access' },
  mfa: { amr: ['mfa'] },
  ...overrides,
});

const sign = (claims: Record<string, unknown>, iat = now()) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setSubject('user-1')
    .setIssuedAt(iat)
    .setExpirationTime(iat + 3600)
    .sign(privateKey);

const accessToken = (extra: Record<string, unknown> = {}, iat?: number) =>
  sign({ client_id: CLIENT, token_use: 'access', auth_time: now(), ...extra }, iat);

describe('audience in client_id and required claims (Cognito-shaped access tokens)', () => {
  it('accepts an access token for the configured client and credits MFA from amr', async () => {
    const verified = await new CredentialVerifier([cognitoIssuer()]).verify(
      await accessToken({ amr: ['pwd', 'otp', 'mfa'], acr: 'urn:cognito:loa:4' }),
    );
    expect(verified).toMatchObject({ subject: 'user-1', realm: 'hotel_employee', mfa: true });
  });

  it('refuses an ID token (token_use id) even though its aud is the client', async () => {
    const verifier = new CredentialVerifier([cognitoIssuer()]);
    const idToken = await sign({ aud: CLIENT, token_use: 'id', auth_time: now() });
    await expect(verifier.verify(idToken)).rejects.toMatchObject({ reason: 'audience_invalid' });
    // Even an ID-type token that names the client is refused by the token_use check.
    const namedClient = await sign({ client_id: CLIENT, token_use: 'id', auth_time: now() });
    await expect(verifier.verify(namedClient)).rejects.toMatchObject({
      reason: 'credential_malformed',
    });
  });

  it('refuses another client, a missing client_id and a missing token_use', async () => {
    const verifier = new CredentialVerifier([cognitoIssuer()]);
    await expect(verifier.verify(await accessToken({ client_id: 'other' }))).rejects.toMatchObject({
      reason: 'audience_invalid',
    });
    await expect(
      verifier.verify(await sign({ token_use: 'access', auth_time: now() })),
    ).rejects.toMatchObject({ reason: 'audience_invalid' });
    await expect(
      verifier.verify(await sign({ client_id: CLIENT, auth_time: now() })),
    ).rejects.toMatchObject({ reason: 'credential_malformed' });
  });

  it('password-only sign-in (amr pwd, acr loa:1) gives no MFA', async () => {
    const verified = await new CredentialVerifier([cognitoIssuer()]).verify(
      await accessToken({ amr: ['pwd'], acr: 'urn:cognito:loa:1' }),
    );
    expect(verified.mfa).toBe(false);
  });

  it('a refreshed token keeps the original auth_time, so MFA freshness still expires', async () => {
    const signedIn = now() - 13 * 3600;
    const refreshed = await new CredentialVerifier([cognitoIssuer()]).verify(
      await accessToken({ amr: ['pwd', 'otp', 'mfa'], auth_time: signedIn }, now()),
    );
    expect(refreshed.mfa).toBe(true);
    expect(
      mfaFailure({ kind: 'interactive', mfa: refreshed.mfa, authTime: refreshed.authTime }, 43_200),
    ).toBe('mfa_stale');
  });

  it('without the options, the default aud check still applies', async () => {
    const plain: TrustedIssuer = {
      issuer: ISSUER,
      audience: CLIENT,
      realm: 'hotel_employee',
      jwks: { keys: [publicJwk] },
    };
    const verifier = new CredentialVerifier([plain]);
    await expect(verifier.verify(await accessToken())).rejects.toMatchObject({
      reason: 'audience_invalid',
    });
  });
});

describe('configuration of the claim checks', () => {
  const base = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://u@127.0.0.1:5432/d',
  };
  const issuer = (extra: Record<string, unknown>) =>
    JSON.stringify([
      {
        issuer: ISSUER,
        audience: CLIENT,
        realm: 'hotel_employee',
        jwksUrl: `${ISSUER}/.well-known/jwks.json`,
        ...extra,
      },
    ]);

  it('accepts audienceClaim and requiredClaims', () => {
    const config = loadConfig({
      ...base,
      HOS_IDENTITY_ISSUERS: issuer({
        audienceClaim: 'client_id',
        requiredClaims: { token_use: 'access' },
      }),
    });
    expect(config.identity.issuers[0]).toMatchObject({
      audienceClaim: 'client_id',
      requiredClaims: { token_use: 'access' },
    });
  });

  it.each([
    [{ audienceClaim: 'scope' }],
    [{ requiredClaims: {} }],
    [{ requiredClaims: { sub: 'x' } }],
    [{ requiredClaims: { token_use: 1 } }],
    [{ requiredClaims: ['token_use'] }],
  ])('refuses %j', (extra) => {
    expect(() => loadConfig({ ...base, HOS_IDENTITY_ISSUERS: issuer(extra) })).toThrow(
      ConfigValidationError,
    );
  });
});
