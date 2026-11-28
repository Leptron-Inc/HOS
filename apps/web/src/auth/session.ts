import { browserOidcConfig, OidcBrowserSession } from '@hos/shared';

/**
 * Hotel staff sign-in: OAuth 2.0 authorization code flow with PKCE, provider-neutral (see
 * browserOidcConfig in @hos/shared for VITE_OIDC_PROVIDER: dev, cognito or oidc). The access token
 * is kept in memory only; browser storage holds only the one-time sign-in round trip.
 */
export function createSession(): OidcBrowserSession | null {
  const config = browserOidcConfig(import.meta.env, {
    origin: window.location.origin,
    devRealm: 'staff',
    devClientId: 'hos-web-local',
  });
  return config === null
    ? null
    : new OidcBrowserSession(config, {
        store: window.sessionStorage,
        pendingKey: 'hos.cell.signin',
        location: {
          get href() {
            return window.location.href;
          },
          assign: (url) => window.location.assign(url),
          replace: (path) => window.history.replaceState(null, '', path),
        },
      });
}

export const currentPath = (): string =>
  `${window.location.pathname}${window.location.search}${window.location.hash}`;
