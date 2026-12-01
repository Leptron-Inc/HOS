import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  beginSignIn,
  browserOidcConfig,
  codeChallenge,
  cognitoOidcConfig,
  completeSignIn,
  refreshTokens,
  signOutUrl,
  type OidcConfig,
} from '../src/oidc.js';

const config: OidcConfig = {
  authorizeUrl: 'http://127.0.0.1:4100/staff/authorize',
  tokenUrl: 'http://127.0.0.1:5173/idp/staff/token',
  logoutUrl: 'http://127.0.0.1:4100/staff/logout',
  clientId: 'hos-web-local',
  redirectUri: 'http://127.0.0.1:5173/auth/callback',
  scope: 'openid',
};

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

describe('PKCE authorization code flow', () => {
  it('computes the S256 challenge as base64url(SHA-256(verifier)) without padding', async () => {
    const verifier = 'dBjftJeZ4CVP-mJ92K1lqAEhCWOgmh5LTKjoPmGDN3w';
    const expected = createHash('sha256').update(verifier).digest('base64url');
    expect(await codeChallenge(verifier)).toBe(expected);
    expect(expected).not.toMatch(/[+/=]/);
  });

  it('builds the authorize URL with state, S256 challenge and no secret', async () => {
    const { url, pending } = await beginSignIn(config, '/workspace?x=1');
    const params = new URL(url).searchParams;
    expect(params.get('response_type')).toBe('code');
    expect(params.get('client_id')).toBe('hos-web-local');
    expect(params.get('state')).toBe(pending.state);
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('code_challenge')).toBe(await codeChallenge(pending.verifier));
    expect(url).not.toContain(pending.verifier);
    expect(pending.returnTo).toBe('/workspace?x=1');
    expect(pending.verifier.length).toBeGreaterThanOrEqual(43);
  });

  it('exchanges the code with the verifier, and refuses a wrong state or a provider error', async () => {
    const { pending } = await beginSignIn(config, '/');
    const seen: string[] = [];
    const fetchFn = (_url: string, init: RequestInit) => {
      seen.push(init.body as string);
      return json({ access_token: 'a.b.c', refresh_token: 'r1', expires_in: 600 });
    };
    const tokens = await completeSignIn(
      config,
      `${config.redirectUri}?code=c1&state=${pending.state}`,
      pending,
      fetchFn,
    );
    expect(tokens.accessToken).toBe('a.b.c');
    expect(tokens.refreshToken).toBe('r1');
    const sent = new URLSearchParams(seen[0]);
    expect(sent.get('grant_type')).toBe('authorization_code');
    expect(sent.get('code_verifier')).toBe(pending.verifier);
    await expect(
      completeSignIn(config, `${config.redirectUri}?code=c1&state=forged`, pending, fetchFn),
    ).rejects.toMatchObject({ code: 'state_mismatch' });
    await expect(
      completeSignIn(config, `${config.redirectUri}?code=c1&state=x`, null, fetchFn),
    ).rejects.toMatchObject({ code: 'state_mismatch' });
    await expect(
      completeSignIn(config, `${config.redirectUri}?error=access_denied`, pending, fetchFn),
    ).rejects.toMatchObject({ code: 'access_denied' });
  });

  it('surfaces a token endpoint error code and refreshes with the refresh token', async () => {
    await expect(
      refreshTokens(config, 'r1', () => json({ error: 'invalid_grant' }, 400)),
    ).rejects.toMatchObject({ code: 'invalid_grant' });
    const tokens = await refreshTokens(config, 'r1', (_u, init) => {
      expect(new URLSearchParams(init.body as string).get('grant_type')).toBe('refresh_token');
      return json({ access_token: 'x.y.z', expires_in: 60 });
    });
    expect(tokens.refreshToken).toBeNull();
  });

  it('builds Cognito managed-login endpoints and refuses a non-https domain', () => {
    const cognito = cognitoOidcConfig({
      domain: 'https://hos-val.auth.eu-west-1.amazoncognito.com/',
      clientId: 'abc',
      redirectUri: 'https://app.example/auth/callback',
    });
    expect(cognito.authorizeUrl).toBe(
      'https://hos-val.auth.eu-west-1.amazoncognito.com/oauth2/authorize',
    );
    expect(cognito.tokenUrl).toBe('https://hos-val.auth.eu-west-1.amazoncognito.com/oauth2/token');
    expect(signOutUrl(cognito, 'https://app.example/')).toContain('/logout?client_id=abc');
    expect(() =>
      cognitoOidcConfig({ domain: 'http://x', clientId: 'a', redirectUri: 'https://a/' }),
    ).toThrow();
  });
});

describe('browser provider selection', () => {
  const app = {
    origin: 'http://127.0.0.1:5173',
    devRealm: 'staff' as const,
    devClientId: 'hos-web-local',
  };
  it('uses the development service only in development builds', () => {
    expect(browserOidcConfig({ DEV: true }, app)?.authorizeUrl).toBe(
      'http://127.0.0.1:4100/staff/authorize',
    );
    expect(browserOidcConfig({ DEV: true }, app)?.tokenUrl).toBe(
      'http://127.0.0.1:5173/idp/staff/token',
    );
    expect(browserOidcConfig({ DEV: false }, app)).toBeNull();
    expect(browserOidcConfig({ DEV: false, VITE_OIDC_PROVIDER: 'dev' }, app)).toBeNull();
  });
  it('configures Cognito and generic providers, requiring https for generic endpoints', () => {
    expect(
      browserOidcConfig(
        {
          VITE_OIDC_PROVIDER: 'cognito',
          VITE_COGNITO_DOMAIN: 'https://d.auth.eu-west-1.amazoncognito.com',
          VITE_OIDC_CLIENT_ID: 'c',
        },
        app,
      )?.tokenUrl,
    ).toBe('https://d.auth.eu-west-1.amazoncognito.com/oauth2/token');
    expect(
      browserOidcConfig(
        {
          VITE_OIDC_PROVIDER: 'oidc',
          VITE_OIDC_AUTHORIZE_URL: 'http://x/a',
          VITE_OIDC_TOKEN_URL: 'https://x/t',
          VITE_OIDC_CLIENT_ID: 'c',
        },
        app,
      ),
    ).toBeNull();
    expect(browserOidcConfig({ VITE_OIDC_PROVIDER: 'cognito' }, app)).toBeNull();
  });
});
