import { describe, expect, it } from 'vitest';
import { OidcBrowserSession, safeReturnPath, type BrowserLocation } from '../src/oidc-session.js';
import type { OidcConfig } from '../src/oidc.js';

const config: OidcConfig = {
  authorizeUrl: 'http://127.0.0.1:4100/staff/authorize',
  tokenUrl: 'http://127.0.0.1:5173/idp/staff/token',
  logoutUrl: 'http://127.0.0.1:4100/staff/logout',
  clientId: 'hos-web-local',
  redirectUri: 'http://127.0.0.1:5173/auth/callback',
  scope: 'openid',
};

function harness(
  href: string,
  tokenBody: unknown = { access_token: 'a1', refresh_token: 'r1', expires_in: 3600 },
) {
  const store = new Map<string, string>();
  const nav = { href, assigned: [] as string[], replaced: [] as string[] };
  const location: BrowserLocation = {
    get href() {
      return nav.href;
    },
    assign: (url) => nav.assigned.push(url),
    replace: (path) => nav.replaced.push(path),
  };
  const requests: URLSearchParams[] = [];
  const session = new OidcBrowserSession(config, {
    store: {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    },
    location,
    pendingKey: 'pending',
    fetchFn: (_url, init) => {
      requests.push(new URLSearchParams(init.body as string));
      return Promise.resolve(new Response(JSON.stringify(tokenBody), { status: 200 }));
    },
  });
  return { session, store, nav, requests };
}

describe('browser session (tokens in memory only)', () => {
  it('sign-in stores only the pending round trip and navigates to the provider', async () => {
    const h = harness('http://127.0.0.1:5173/?organization=o#invitation=t');
    await h.session.signIn('/?organization=o#invitation=t');
    expect(h.nav.assigned[0]).toMatch(/^http:\/\/127\.0\.0\.1:4100\/staff\/authorize\?/);
    const pending = JSON.parse(h.store.get('pending') ?? '{}') as Record<string, string>;
    expect(Object.keys(pending).sort()).toEqual(['returnTo', 'state', 'verifier']);
    expect(h.session.accessToken).toBeNull();
  });

  it('the callback exchanges the code, clears the pending data and restores the return path', async () => {
    const h = harness('http://127.0.0.1:5173/');
    await h.session.signIn('/?organization=o#invitation=t');
    const { state } = JSON.parse(h.store.get('pending') ?? '{}') as { state: string };
    h.nav.href = `http://127.0.0.1:5173/auth/callback?code=c1&state=${state}`;
    expect(h.session.isCallback()).toBe(true);
    expect(await h.session.completeCallback()).toBe('a1');
    expect(h.store.has('pending')).toBe(false);
    expect(h.nav.replaced).toEqual(['/?organization=o#invitation=t']);
    expect(h.session.accessToken).toBe('a1');
  });

  it('a callback without matching pending data fails and still clears the address bar', async () => {
    const h = harness('http://127.0.0.1:5173/auth/callback?code=c1&state=forged');
    await expect(h.session.completeCallback()).rejects.toMatchObject({ code: 'state_mismatch' });
    expect(h.nav.replaced).toEqual(['/']);
    expect(h.session.accessToken).toBeNull();
  });

  it('refreshes before expiry and ends the session when refresh is refused', async () => {
    const h = harness('http://127.0.0.1:5173/');
    await h.session.signIn('/');
    const { state } = JSON.parse(h.store.get('pending') ?? '{}') as { state: string };
    h.nav.href = `http://127.0.0.1:5173/auth/callback?code=c&state=${state}`;
    await h.session.completeCallback();
    expect(h.session.msUntilRefresh()).toBeGreaterThan(3_400_000);
    expect(await h.session.refresh()).toBe('a1');
    expect(h.requests.at(-1)?.get('grant_type')).toBe('refresh_token');
    const refused = harness('http://127.0.0.1:5173/', { error: 'invalid_grant' });
    expect(await refused.session.refresh()).toBeNull();
  });

  it('sign-out forgets the token and ends the provider session', () => {
    const h = harness('http://127.0.0.1:5173/');
    h.session.signOut('http://127.0.0.1:5173/');
    expect(h.nav.assigned[0]).toContain('/staff/logout?client_id=hos-web-local');
  });

  it('accepts only same-origin return paths', () => {
    expect(safeReturnPath('/a?b#c')).toBe('/a?b#c');
    for (const bad of [
      '//evil.example',
      'https://evil.example',
      `/${String.fromCharCode(92)}evil`,
      42,
      null,
    ])
      expect(safeReturnPath(bad)).toBe('/');
  });
});
