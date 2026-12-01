import {
  beginSignIn,
  completeSignIn,
  OidcError,
  refreshTokens,
  signOutUrl,
  type OidcConfig,
  type OidcTokens,
  type PendingSignIn,
} from './oidc.js';

/** The browser pieces the session needs, injected so the logic is testable without a DOM. */
export interface PendingStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}
export interface BrowserLocation {
  /** The current absolute URL. */
  readonly href: string;
  /** Full navigation (to the provider). */
  assign(url: string): void;
  /** Same-document URL change without navigation (history.replaceState). */
  replace(path: string): void;
}

const REFRESH_MARGIN_MS = 60_000;

/** Only same-origin paths are accepted as a return location (no open redirect). */
export function safeReturnPath(value: unknown): string {
  return typeof value === 'string' &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.includes('\\')
    ? value
    : '/';
}

/**
 * A signed-in browser session: the access token lives in this object only (memory). Pending
 * sign-in data (state, verifier, return path) is kept in the given store only for the round trip.
 */
export class OidcBrowserSession {
  private tokens: OidcTokens | null = null;

  constructor(
    private readonly config: OidcConfig,
    private readonly options: {
      readonly store: PendingStore;
      readonly location: BrowserLocation;
      readonly pendingKey: string;
      readonly fetchFn?: (input: string, init: RequestInit) => Promise<Response>;
    },
  ) {}

  get accessToken(): string | null {
    return this.tokens?.accessToken ?? null;
  }

  isCallback(): boolean {
    return (
      new URL(this.options.location.href).pathname === new URL(this.config.redirectUri).pathname
    );
  }

  async signIn(returnTo: string, prompt?: 'login'): Promise<void> {
    const { url, pending } = await beginSignIn(
      this.config,
      safeReturnPath(returnTo),
      prompt !== undefined ? { prompt } : {},
    );
    this.options.store.setItem(this.options.pendingKey, JSON.stringify(pending));
    this.options.location.assign(url);
  }

  /** Completes the redirect from the provider; returns the access token. */
  async completeCallback(): Promise<string> {
    const raw = this.options.store.getItem(this.options.pendingKey);
    this.options.store.removeItem(this.options.pendingKey);
    let pending: PendingSignIn | null = null;
    try {
      const parsed = raw === null ? null : (JSON.parse(raw) as Partial<PendingSignIn>);
      if (
        parsed !== null &&
        typeof parsed.state === 'string' &&
        typeof parsed.verifier === 'string'
      ) {
        pending = {
          state: parsed.state,
          verifier: parsed.verifier,
          returnTo: safeReturnPath(parsed.returnTo),
        };
      }
    } catch {
      pending = null;
    }
    try {
      this.tokens = await completeSignIn(
        this.config,
        this.options.location.href,
        pending,
        this.options.fetchFn,
      );
    } finally {
      // The code and state never stay in the address bar or history.
      this.options.location.replace(pending?.returnTo ?? '/');
    }
    return this.tokens.accessToken;
  }

  /** Milliseconds until the token should be refreshed, or null when no refresh is possible. */
  msUntilRefresh(now = Date.now()): number | null {
    const refreshToken = this.tokens?.refreshToken;
    if (refreshToken === undefined || refreshToken === null || this.tokens === null) return null;
    return Math.max(0, this.tokens.expiresAt - REFRESH_MARGIN_MS - now);
  }

  /** Refreshes the access token; on failure the session ends (returns null). */
  async refresh(): Promise<string | null> {
    const refreshToken = this.tokens?.refreshToken;
    if (refreshToken === undefined || refreshToken === null) return null;
    try {
      this.tokens = await refreshTokens(this.config, refreshToken, this.options.fetchFn);
      return this.tokens.accessToken;
    } catch (error) {
      if (!(error instanceof OidcError)) throw error;
      this.tokens = null;
      return null;
    }
  }

  /** Forgets the tokens and ends the provider session when the provider supports it. */
  signOut(afterSignOut: string): void {
    this.tokens = null;
    this.options.location.assign(signOutUrl(this.config, afterSignOut) ?? afterSignOut);
  }
}
