/**
 * The signed-in user's access token, kept for this browser tab only (sessionStorage).
 *
 * The identity provider is not chosen yet (D-021). In development the token comes from the local
 * development identity issuer (tools/dev-identity, proxied at /idp); production builds offer no
 * sign-in until a provider is integrated.
 */
const KEY = 'hos.cell.token';

export function storedToken(): string | null {
  return sessionStorage.getItem(KEY);
}

export function storeToken(token: string | null): void {
  if (token === null) sessionStorage.removeItem(KEY);
  else sessionStorage.setItem(KEY, token);
}

export async function devSignIn(subject: string): Promise<string> {
  const response = await fetch('/idp/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ issuer: 'staff', subject }),
  });
  if (!response.ok) throw new Error('sign-in failed');
  const body = (await response.json()) as { access_token?: unknown };
  if (typeof body.access_token !== 'string') throw new Error('sign-in failed');
  return body.access_token;
}
