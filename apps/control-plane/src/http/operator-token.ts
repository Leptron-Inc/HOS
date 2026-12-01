import { jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { ControlPlaneConfig } from '../config.js';

/**
 * Verifies a Leptron operator's access token (map §1.2): signature, issuer, audience (in `aud` or,
 * for providers whose access tokens name the client, `client_id`), exact required claims such as
 * `token_use`, and MFA from the issuer's configured `amr` values with a fresh `auth_time` that is
 * not in the future. Permissions never come from the token: they come from the operator grant.
 */
export type OperatorTokenFailure = 'unauthenticated' | 'mfa_required';

export class OperatorTokenError extends Error {
  constructor(readonly failure: OperatorTokenFailure) {
    super(failure);
    this.name = 'OperatorTokenError';
  }
}

const FUTURE_TOLERANCE_SECONDS = 60;

export async function verifyOperatorToken(
  token: string,
  keys: JWTVerifyGetKey,
  operator: ControlPlaneConfig['operator'],
  nowSeconds: number = Date.now() / 1000,
): Promise<{ subject: string }> {
  let payload: Record<string, unknown> & { sub?: string };
  try {
    ({ payload } = await jwtVerify(token, keys, {
      issuer: operator.issuer,
      ...(operator.audienceClaim === 'client_id' ? {} : { audience: operator.audience }),
      algorithms: ['ES256', 'RS256', 'PS256', 'EdDSA'],
      requiredClaims: ['sub', 'exp', 'iat'],
      clockTolerance: 30,
    }));
  } catch {
    throw new OperatorTokenError('unauthenticated');
  }
  if (operator.audienceClaim === 'client_id' && payload.client_id !== operator.audience)
    throw new OperatorTokenError('unauthenticated');
  for (const [claim, value] of Object.entries(operator.requiredClaims)) {
    if (payload[claim] !== value) throw new OperatorTokenError('unauthenticated');
  }
  const subject = payload.sub ?? '';
  if (subject === '' || subject.length > 500) throw new OperatorTokenError('unauthenticated');
  const amr: unknown[] = Array.isArray(payload.amr) ? payload.amr : [];
  const authTime = typeof payload.auth_time === 'number' ? payload.auth_time : 0;
  const age = nowSeconds - authTime;
  const mfa =
    amr.some((v) => typeof v === 'string' && operator.mfaAmr.includes(v)) &&
    age <= operator.mfaMaxAgeSeconds &&
    age >= -FUTURE_TOLERANCE_SECONDS;
  if (!mfa) throw new OperatorTokenError('mfa_required');
  return { subject };
}
