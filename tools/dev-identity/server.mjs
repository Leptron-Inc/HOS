#!/usr/bin/env node
/**
 * LOCAL DEVELOPMENT identity issuer. Stands in for the identity provider, which is not chosen yet
 * (D-021). It signs real ES256 access tokens with the key from tools/local/setup.mjs; the cell API
 * and the Control Plane verify them exactly as they would verify a real provider's tokens.
 *
 * It has no passwords: anyone who can reach it can sign in as any subject. It therefore listens
 * on 127.0.0.1 only and refuses to start with NODE_ENV=production.
 *
 *   GET  /.well-known/jwks.json      public key
 *   GET  /{staff|operators}/authorize    OAuth 2.0 authorization code flow with PKCE (S256 only):
 *        sign-in page (user name, and whether MFA was completed), provider session cookie
 *   POST /{staff|operators}/token        authorization_code (verifier checked) and refresh_token
 *        grants; refresh rotates the refresh token and keeps the original auth_time and amr
 *   GET  /{staff|operators}/logout       ends the provider session, back to a registered origin
 *   POST /token {"issuer","subject"}     scripted sign-in for tools/local/demo-workflow.mjs only
 *
 * Access tokens carry aud, client_id and token_use "access", like a provider's (for example
 * Cognito) access tokens, so the APIs' audience and token-type checks are exercised.
 */
import { createHash, createPrivateKey, randomBytes, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.NODE_ENV === 'production') {
  console.error('dev-identity refuses to run with NODE_ENV=production');
  process.exit(1);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const keyFile = join(root, '.local', 'dev-identity-key.json');
const { kid, privateJwk, publicJwk } = JSON.parse(readFileSync(keyFile, 'utf8'));
const privateKey = createPrivateKey({ key: privateJwk, format: 'jwk' });
const PORT = Number(process.env.DEV_IDENTITY_PORT ?? 4100);
const base = `http://127.0.0.1:${PORT}`;
const ISSUERS = {
  staff: { issuer: `${base}/staff`, audience: 'hos-cell-local' },
  operators: { issuer: `${base}/operators`, audience: 'hos-control-plane-local' },
};
const LIFETIME_SECONDS = 3600;
const CODE_SECONDS = 60;
const REFRESH_SECONDS = 8 * 3600;
/** Registered public clients (browser apps): exact redirect URIs, one realm each. */
const CLIENTS = {
  'hos-web-local': {
    realm: 'staff',
    redirectUris: ['http://127.0.0.1:5173/auth/callback', 'http://localhost:5173/auth/callback'],
    origins: ['http://127.0.0.1:5173', 'http://localhost:5173'],
  },
  'hos-cp-web-local': {
    realm: 'operators',
    redirectUris: ['http://127.0.0.1:5174/auth/callback', 'http://localhost:5174/auth/callback'],
    origins: ['http://127.0.0.1:5174', 'http://localhost:5174'],
  },
};
const sessions = new Map(); // session id -> { realm, subject, authTime, amr }
const codes = new Map(); // code -> { client, redirectUri, challenge, session, expires }
const refreshTokens = new Map(); // token -> { client, realm, subject, authTime, amr, expires }
const opaque = () => randomBytes(32).toString('base64url');
const html = (value) => String(value).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function token(issuer, subject, extra = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'ES256', typ: 'JWT', kid };
  const payload = {
    iss: issuer.issuer,
    aud: issuer.audience,
    sub: subject,
    iat: now,
    exp: now + LIFETIME_SECONDS,
    auth_time: now,
    amr: ['pwd', 'mfa'],
    jti: randomUUID(),
    token_use: 'access',
    ...extra,
  };
  const input = `${b64(header)}.${b64(payload)}`;
  const signature = sign('sha256', Buffer.from(input), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${input}.${signature.toString('base64url')}`;
}

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(body));
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', base);
  if (request.method === 'GET' && url.pathname === '/.well-known/jwks.json') {
    return send(response, 200, { keys: [publicJwk] });
  }
  if (request.method === 'GET' && url.pathname === '/health')
    return send(response, 200, { status: 'ok' });
  const oauth = /^\/(staff|operators)\/(authorize|token|logout)$/.exec(url.pathname);
  if (oauth !== null) {
    handleOAuth(request, response, url, oauth[1], oauth[2]).catch(() =>
      send(response, 500, { error: 'server_error' }),
    );
    return undefined;
  }
  if (request.method === 'POST' && url.pathname === '/token') {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 4096) request.destroy();
    });
    request.on('end', () => {
      let input;
      try {
        input = JSON.parse(raw || '{}');
      } catch {
        return send(response, 400, { error: 'invalid_json' });
      }
      const issuer = ISSUERS[input.issuer];
      const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
      if (issuer === undefined || !/^[A-Za-z0-9@._:-]{1,200}$/.test(subject)) {
        return send(response, 400, {
          error: 'issuer must be staff or operators; subject 1-200 safe characters',
        });
      }
      send(response, 200, {
        access_token: token(issuer, subject),
        token_type: 'Bearer',
        expires_in: LIFETIME_SECONDS,
      });
    });
    return undefined;
  }
  return send(response, 404, { error: 'not_found' });
});

function readBody(request, limit = 8192) {
  return new Promise((resolveBody, reject) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > limit) {
        request.destroy();
        reject(new Error('too large'));
      }
    });
    request.on('end', () => resolveBody(raw));
    request.on('error', reject);
  });
}

function cookie(request, name) {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

function redirect(response, location, headers = {}) {
  response.writeHead(302, { location, 'cache-control': 'no-store', ...headers });
  response.end();
}

/** Validates an authorization request; returns the parameters or { error }. */
function authorizeParams(params, realm) {
  const clientId = params.get('client_id') ?? '';
  const client = CLIENTS[clientId];
  const redirectUri = params.get('redirect_uri') ?? '';
  if (client === undefined || client.realm !== realm) return { error: 'unknown client' };
  if (!client.redirectUris.includes(redirectUri)) return { error: 'redirect_uri not registered' };
  if (params.get('response_type') !== 'code') return { error: 'response_type must be code' };
  const challenge = params.get('code_challenge') ?? '';
  if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge))
    return { error: 'PKCE S256 code_challenge required' };
  return {
    clientId,
    redirectUri,
    challenge,
    state: params.get('state') ?? '',
    scope: params.get('scope') ?? 'openid',
    prompt: params.get('prompt'),
  };
}

function issueCode(response, sessionId, a, headers = {}) {
  const code = opaque();
  codes.set(code, {
    client: a.clientId,
    redirectUri: a.redirectUri,
    challenge: a.challenge,
    session: sessionId,
    expires: Date.now() + CODE_SECONDS * 1000,
  });
  const target = new URL(a.redirectUri);
  target.searchParams.set('code', code);
  if (a.state !== '') target.searchParams.set('state', a.state);
  return redirect(response, target.toString(), headers);
}

function signInPage(response, realm, a, problem) {
  const fields = {
    client_id: a.clientId,
    redirect_uri: a.redirectUri,
    state: a.state,
    scope: a.scope,
    code_challenge: a.challenge,
    response_type: 'code',
    code_challenge_method: 'S256',
  };
  const hidden = Object.entries(fields)
    .map(([k, v]) => '<input type="hidden" name="' + k + '" value="' + html(v) + '">')
    .join('');
  response.writeHead(problem ? 400 : 200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' " +
      Object.values(CLIENTS)
        .flatMap((c) => c.origins)
        .join(' '),
    'x-frame-options': 'DENY',
  });
  response.end(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sign in (local)</title>' +
      '<style>body{font:16px system-ui;max-width:28rem;margin:4rem auto;padding:0 1rem}' +
      'label{display:block;margin:1rem 0}input[type=text]{width:100%;padding:.5rem}' +
      'button{padding:.5rem 1rem}.note{background:#fff4d6;padding:.75rem}</style></head><body>' +
      '<h1>Sign in</h1><p class="note">Local development identity service (' +
      html(realm) +
      '). No passwords: any user name is accepted. Never deploy.</p>' +
      (problem ? '<p role="alert">' + html(problem) + '</p>' : '') +
      '<form method="post" action="/' +
      html(realm) +
      '/authorize">' +
      hidden +
      '<label>User name <input type="text" name="subject" required ' +
      'pattern="[A-Za-z0-9@._:\\-]{1,200}" autocomplete="username" autofocus></label>' +
      '<label><input type="checkbox" name="mfa" value="1" checked> Second factor completed (MFA)</label>' +
      '<button type="submit">Sign in</button></form></body></html>',
  );
}

async function handleOAuth(request, response, url, realm, action) {
  const issuer = ISSUERS[realm];
  const sessionCookie = 'hos_dev_idp_' + realm;
  if (action === 'authorize' && request.method === 'GET') {
    const a = authorizeParams(url.searchParams, realm);
    if (a.error !== undefined)
      return send(response, 400, { error: 'invalid_request', error_description: a.error });
    const sid = cookie(request, sessionCookie);
    if (a.prompt !== 'login' && sid !== undefined && sessions.get(sid)?.realm === realm)
      return issueCode(response, sid, a);
    return signInPage(response, realm, a);
  }
  if (action === 'authorize' && request.method === 'POST') {
    const params = new URLSearchParams(await readBody(request));
    const a = authorizeParams(params, realm);
    if (a.error !== undefined)
      return send(response, 400, { error: 'invalid_request', error_description: a.error });
    const subject = (params.get('subject') ?? '').trim();
    if (!/^[A-Za-z0-9@._:-]{1,200}$/.test(subject))
      return signInPage(response, realm, a, 'Enter a user name (letters, digits, @ . _ : -).');
    const sid = opaque();
    sessions.set(sid, {
      realm,
      subject,
      authTime: Math.floor(Date.now() / 1000),
      amr: params.get('mfa') === '1' ? ['pwd', 'mfa'] : ['pwd'],
    });
    return issueCode(response, sid, a, {
      'set-cookie': sessionCookie + '=' + sid + '; HttpOnly; SameSite=Lax; Path=/' + realm,
    });
  }
  if (action === 'token' && request.method === 'POST') {
    const params = new URLSearchParams(await readBody(request));
    const clientId = params.get('client_id') ?? '';
    const client = CLIENTS[clientId];
    if (client === undefined || client.realm !== realm)
      return send(response, 401, { error: 'invalid_client' });
    let grant;
    if (params.get('grant_type') === 'authorization_code') {
      const code = params.get('code') ?? '';
      const entry = codes.get(code);
      codes.delete(code); // single use, even when the exchange fails
      const verifier = params.get('code_verifier') ?? '';
      if (
        entry === undefined ||
        entry.expires < Date.now() ||
        entry.client !== clientId ||
        entry.redirectUri !== params.get('redirect_uri') ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
        createHash('sha256').update(verifier).digest('base64url') !== entry.challenge
      )
        return send(response, 400, { error: 'invalid_grant' });
      const session = sessions.get(entry.session);
      if (session === undefined) return send(response, 400, { error: 'invalid_grant' });
      grant = { subject: session.subject, authTime: session.authTime, amr: session.amr };
    } else if (params.get('grant_type') === 'refresh_token') {
      const presented = params.get('refresh_token') ?? '';
      const old = refreshTokens.get(presented);
      refreshTokens.delete(presented); // rotation: each refresh token works once
      if (old === undefined || old.expires < Date.now() || old.client !== clientId)
        return send(response, 400, { error: 'invalid_grant' });
      grant = old; // the original auth_time and amr are kept, as Cognito does
    } else {
      return send(response, 400, { error: 'unsupported_grant_type' });
    }
    const refresh = opaque();
    refreshTokens.set(refresh, {
      client: clientId,
      realm,
      subject: grant.subject,
      authTime: grant.authTime,
      amr: grant.amr,
      expires: Date.now() + REFRESH_SECONDS * 1000,
    });
    return send(response, 200, {
      access_token: token(issuer, grant.subject, {
        client_id: clientId,
        auth_time: grant.authTime,
        amr: grant.amr,
      }),
      refresh_token: refresh,
      token_type: 'Bearer',
      expires_in: LIFETIME_SECONDS,
    });
  }
  if (action === 'logout' && request.method === 'GET') {
    const clientId = url.searchParams.get('client_id') ?? '';
    const client = CLIENTS[clientId];
    const sid = cookie(request, sessionCookie);
    if (sid !== undefined) sessions.delete(sid);
    for (const [k, v] of refreshTokens)
      if (v.realm === realm && v.client === clientId) refreshTokens.delete(k);
    const target = url.searchParams.get('logout_uri') ?? '';
    const allowed =
      client !== undefined &&
      client.origins.some((o) => target === o || target.startsWith(o + '/'));
    const clear = {
      'set-cookie': sessionCookie + '=; HttpOnly; SameSite=Lax; Path=/' + realm + '; Max-Age=0',
    };
    if (allowed) return redirect(response, target, clear);
    response.writeHead(200, { 'content-type': 'text/plain', ...clear });
    return response.end('Signed out.');
  }
  return send(response, 405, { error: 'method_not_allowed' });
}

server.listen(PORT, '127.0.0.1', () =>
  console.log(`dev-identity (LOCAL ONLY) listening on ${base}`),
);
