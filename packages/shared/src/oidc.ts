/**
 * Provider-neutral OAuth 2.0 authorization code flow with PKCE (RFC 7636) for the browser apps.
 *
 * - Works with any standards-based provider: the local development issuer (tools/dev-identity) or
 *   Amazon Cognito managed login (see cognitoOidcConfig).
 * - Tokens are kept in memory only. The only values written to sessionStorage are the one-time
 *   `state`, PKCE verifier and return location, for the round trip to the provider; they are removed
 *   when the callback is handled.
 * - The provider's own session (its cookie) is what keeps a user signed in across page loads: a
 *   reload starts the flow again, and the provider answers without a prompt while its session lasts.
 */
export interface OidcConfig {
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  /** Optional provider sign-out endpoint; called with client_id and logout_uri. */
  readonly logoutUrl?: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scope: string;
}

export interface OidcTokens {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  /** Milliseconds since the epoch. */
  readonly expiresAt: number;
}

export interface PendingSignIn {
  readonly state: string;
  readonly verifier: string;
  readonly returnTo: string;
}

export class OidcError extends Error {
  constructor(readonly code: string) {
    super(`sign-in failed: ${code}`);
    this.name = 'OidcError';
  }
}

const base64Url = (bytes: Uint8Array): string => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export function randomToken(byteLength = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

/** S256 code challenge for a verifier (RFC 7636 §4.2). */
export async function codeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

export async function beginSignIn(
  config: OidcConfig,
  returnTo: string,
  options: { readonly prompt?: 'login' } = {},
): Promise<{ readonly url: string; readonly pending: PendingSignIn }> {
  const pending: PendingSignIn = { state: randomToken(), verifier: randomToken(48), returnTo };
  const url = new URL(config.authorizeUrl);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: config.scope,
    state: pending.state,
    code_challenge: await codeChallenge(pending.verifier),
    code_challenge_method: 'S256',
    ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
  }).toString();
  return { url: url.toString(), pending };
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

async function tokenRequest(
  config: OidcConfig,
  body: Record<string, string>,
  fetchFn: Fetch,
): Promise<OidcTokens> {
  const response = await fetchFn(config.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ client_id: config.clientId, ...body }).toString(),
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await response.json()) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (!response.ok || typeof parsed.access_token !== 'string') {
    throw new OidcError(typeof parsed.error === 'string' ? parsed.error : 'token_request_failed');
  }
  const expiresIn = typeof parsed.expires_in === 'number' ? parsed.expires_in : 300;
  return {
    accessToken: parsed.access_token,
    refreshToken: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : null,
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

/** Handles the provider's redirect: checks `state`, then exchanges the code with the verifier. */
export async function completeSignIn(
  config: OidcConfig,
  callbackUrl: string,
  pending: PendingSignIn | null,
  fetchFn: Fetch = fetch,
): Promise<OidcTokens> {
  const params = new URL(callbackUrl).searchParams;
  const error = params.get('error');
  if (error !== null) throw new OidcError(error.slice(0, 64));
  const code = params.get('code');
  if (pending === null || params.get('state') !== pending.state)
    throw new OidcError('state_mismatch');
  if (code === null || code === '') throw new OidcError('code_missing');
  return tokenRequest(
    config,
    {
      grant_type: 'authorization_code',
      code,
      redirect_uri: config.redirectUri,
      code_verifier: pending.verifier,
    },
    fetchFn,
  );
}

export function refreshTokens(
  config: OidcConfig,
  refreshToken: string,
  fetchFn: Fetch = fetch,
): Promise<OidcTokens> {
  return tokenRequest(
    config,
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    fetchFn,
  );
}

/** Provider sign-out URL (ends the provider session so the next sign-in prompts again). */
export function signOutUrl(config: OidcConfig, logoutUri: string): string | null {
  if (config.logoutUrl === undefined) return null;
  const url = new URL(config.logoutUrl);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    logout_uri: logoutUri,
  }).toString();
  return url.toString();
}

/**
 * Amazon Cognito managed login endpoints for a user-pool domain (identity-provider evaluation
 * draft; D-021). Access tokens from these endpoints carry `client_id` and `token_use: access`:
 * configure the API issuer with `audienceClaim: "client_id"` and
 * `requiredClaims: {"token_use": "access"}`.
 */
export function cognitoOidcConfig(options: {
  readonly domain: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly scope?: string;
}): OidcConfig {
  const domain = options.domain.replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(domain))
    throw new Error('Cognito domain must be an https origin');
  return {
    authorizeUrl: `${domain}/oauth2/authorize`,
    tokenUrl: `${domain}/oauth2/token`,
    logoutUrl: `${domain}/logout`,
    clientId: options.clientId,
    redirectUri: options.redirectUri,
    scope: options.scope ?? 'openid',
  };
}

/** The build-time settings a browser app passes in (Vite `import.meta.env`). */
export interface OidcEnv {
  readonly DEV?: boolean;
  readonly VITE_OIDC_PROVIDER?: string;
  readonly VITE_DEV_IDENTITY_URL?: string;
  readonly VITE_COGNITO_DOMAIN?: string;
  readonly VITE_OIDC_CLIENT_ID?: string;
  readonly VITE_OIDC_AUTHORIZE_URL?: string;
  readonly VITE_OIDC_TOKEN_URL?: string;
  readonly VITE_OIDC_LOGOUT_URL?: string;
  readonly VITE_OIDC_SCOPE?: string;
}

/**
 * Chooses the provider for a browser app:
 * - `dev` (default in development only): the local development identity service; its token
 *   endpoint is reached through the dev server's /idp proxy. Never used by a production build.
 * - `cognito`: Amazon Cognito managed login (VITE_COGNITO_DOMAIN, VITE_OIDC_CLIENT_ID).
 * - `oidc`: any provider (VITE_OIDC_AUTHORIZE_URL, VITE_OIDC_TOKEN_URL, optional
 *   VITE_OIDC_LOGOUT_URL, VITE_OIDC_CLIENT_ID, VITE_OIDC_SCOPE).
 * Returns null when nothing usable is configured: the app then offers no sign-in.
 */
export function browserOidcConfig(
  env: OidcEnv,
  app: {
    readonly origin: string;
    readonly devRealm: 'staff' | 'operators';
    readonly devClientId: string;
  },
): OidcConfig | null {
  const redirectUri = `${app.origin}/auth/callback`;
  const provider = env.VITE_OIDC_PROVIDER ?? (env.DEV === true ? 'dev' : '');
  const clientId = env.VITE_OIDC_CLIENT_ID ?? '';
  if (provider === 'dev') {
    if (env.DEV !== true) return null;
    const idp = env.VITE_DEV_IDENTITY_URL ?? 'http://127.0.0.1:4100';
    return {
      authorizeUrl: `${idp}/${app.devRealm}/authorize`,
      tokenUrl: `${app.origin}/idp/${app.devRealm}/token`,
      logoutUrl: `${idp}/${app.devRealm}/logout`,
      clientId: app.devClientId,
      redirectUri,
      scope: 'openid',
    };
  }
  if (provider === 'cognito' && (env.VITE_COGNITO_DOMAIN ?? '') !== '' && clientId !== '') {
    return cognitoOidcConfig({
      domain: env.VITE_COGNITO_DOMAIN ?? '',
      clientId,
      redirectUri,
      ...(env.VITE_OIDC_SCOPE !== undefined ? { scope: env.VITE_OIDC_SCOPE } : {}),
    });
  }
  const authorizeUrl = env.VITE_OIDC_AUTHORIZE_URL ?? '';
  const tokenUrl = env.VITE_OIDC_TOKEN_URL ?? '';
  if (
    provider === 'oidc' &&
    authorizeUrl.startsWith('https://') &&
    tokenUrl.startsWith('https://') &&
    clientId !== ''
  ) {
    return {
      authorizeUrl,
      tokenUrl,
      ...(env.VITE_OIDC_LOGOUT_URL !== undefined ? { logoutUrl: env.VITE_OIDC_LOGOUT_URL } : {}),
      clientId,
      redirectUri,
      scope: env.VITE_OIDC_SCOPE ?? 'openid',
    };
  }
  return null;
}
