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
 *   POST /token {"issuer":"staff"|"operators","subject":"..."}   -> { access_token, expires_in }
 */
import { createPrivateKey, randomUUID, sign } from 'node:crypto';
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

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

function token(issuer, subject) {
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

server.listen(PORT, '127.0.0.1', () =>
  console.log(`dev-identity (LOCAL ONLY) listening on ${base}`),
);
