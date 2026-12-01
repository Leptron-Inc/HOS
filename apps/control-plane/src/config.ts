import { readFileSync } from 'node:fs';
import { z } from 'zod';

/** Control Plane configuration from the environment; validated at startup, never echoed. */
const Cell = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,64}$/),
  url: z.string().url(),
  audience: z.string().min(1).max(200),
});
const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  CP_HOST: z.string().default('127.0.0.1'),
  CP_PORT: z.coerce.number().int().min(0).max(65_535).default(4000),
  CP_DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//),
  CP_OPERATOR_ISSUER: z.string().min(1),
  CP_OPERATOR_AUDIENCE: z.string().min(1),
  CP_OPERATOR_JWKS: z.string().optional(),
  CP_OPERATOR_JWKS_URL: z.string().url().startsWith('https://').optional(),
  CP_OPERATOR_MFA_AMR: z.string().min(1),
  CP_OPERATOR_AUDIENCE_CLAIM: z.enum(['aud', 'client_id']).default('aud'),
  CP_OPERATOR_REQUIRED_CLAIMS: z.string().optional(),
  CP_MFA_MAX_AGE_SECONDS: z.coerce.number().int().min(60).max(86_400).default(43_200),
  CP_PROVISIONING_ISSUER: z.string().min(1),
  CP_PROVISIONING_SUBJECT: z.string().min(1),
  CP_PROVISIONING_KEY_FILE: z.string().min(1),
  CP_CELLS: z.string().min(2),
});

const RESERVED_CLAIMS = ['iss', 'sub', 'aud', 'exp', 'nbf', 'iat', 'client_id'];
const RequiredClaims = z
  .record(
    z
      .string()
      .regex(/^[a-z][a-z0-9_:]{0,63}$/)
      .refine((k) => !RESERVED_CLAIMS.includes(k)),
    z.string().min(1).max(200),
  )
  .refine((v) => Object.keys(v).length <= 10);

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export interface ControlPlaneConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: string;
  readonly operator: {
    readonly issuer: string;
    readonly audience: string;
    readonly jwks: { keys: Record<string, unknown>[] } | null;
    readonly jwksUrl: string | null;
    readonly mfaAmr: readonly string[];
    readonly mfaMaxAgeSeconds: number;
    /** Where the audience is carried: `aud`, or `client_id` (for example Cognito access tokens). */
    readonly audienceClaim: 'aud' | 'client_id';
    /** Claims that must have exactly these values, for example `{"token_use": "access"}`. */
    readonly requiredClaims: Readonly<Record<string, string>>;
  };
  readonly provisioning: {
    readonly issuer: string;
    readonly subject: string;
    readonly key: { readonly kid: string; readonly privateJwk: Record<string, unknown> };
  };
  readonly cells: readonly z.infer<typeof Cell>[];
}

export function loadConfig(env: NodeJS.ProcessEnv): ControlPlaneConfig {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    throw new Error(
      `invalid Control Plane configuration: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`,
    );
  }
  const e = parsed.data;
  if (e.CP_OPERATOR_JWKS === undefined && e.CP_OPERATOR_JWKS_URL === undefined) {
    throw new Error(
      'invalid Control Plane configuration: CP_OPERATOR_JWKS or CP_OPERATOR_JWKS_URL',
    );
  }
  const requiredClaims = RequiredClaims.safeParse(
    e.CP_OPERATOR_REQUIRED_CLAIMS === undefined ? {} : safeJson(e.CP_OPERATOR_REQUIRED_CLAIMS),
  );
  if (!requiredClaims.success) {
    throw new Error('invalid Control Plane configuration: CP_OPERATOR_REQUIRED_CLAIMS');
  }
  const cells = z.array(Cell).min(1).parse(JSON.parse(e.CP_CELLS));
  if (e.NODE_ENV === 'production' && cells.some((c) => !c.url.startsWith('https://'))) {
    throw new Error('invalid Control Plane configuration: cell URLs must use https in production');
  }
  const key = JSON.parse(readFileSync(e.CP_PROVISIONING_KEY_FILE, 'utf8')) as {
    kid: string;
    privateJwk: Record<string, unknown>;
  };
  if (typeof key.kid !== 'string' || typeof key.privateJwk !== 'object') {
    throw new Error('invalid Control Plane configuration: CP_PROVISIONING_KEY_FILE');
  }
  return {
    nodeEnv: e.NODE_ENV,
    host: e.CP_HOST,
    port: e.CP_PORT,
    databaseUrl: e.CP_DATABASE_URL,
    operator: {
      issuer: e.CP_OPERATOR_ISSUER,
      audience: e.CP_OPERATOR_AUDIENCE,
      jwks:
        e.CP_OPERATOR_JWKS === undefined
          ? null
          : (JSON.parse(e.CP_OPERATOR_JWKS) as { keys: Record<string, unknown>[] }),
      jwksUrl: e.CP_OPERATOR_JWKS_URL ?? null,
      mfaAmr: e.CP_OPERATOR_MFA_AMR.split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      mfaMaxAgeSeconds: e.CP_MFA_MAX_AGE_SECONDS,
      audienceClaim: e.CP_OPERATOR_AUDIENCE_CLAIM,
      requiredClaims: requiredClaims.data,
    },
    provisioning: { issuer: e.CP_PROVISIONING_ISSUER, subject: e.CP_PROVISIONING_SUBJECT, key },
    cells,
  };
}
