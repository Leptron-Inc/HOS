/**
 * Environment configuration, validated once at start-up. Nothing here has a credential default:
 * connection strings must be supplied by the environment, and NODE_ENV must be stated explicitly so
 * a production process can never fall back to development settings. Error messages never echo
 * values, because values can contain secrets.
 *
 * Settings that only some processes need (the security-log connection for the API, the worker
 * and relay connections for workers) are format-checked here and required by each process at
 * start-up (requireSettings).
 */
export type NodeEnvironment = 'development' | 'test' | 'production';
export type CellRealm = 'hotel_employee' | 'guest' | 'machine';

export interface DatabaseConfig {
  /** hos_api (API) runtime connection string. May contain credentials: never log it. */
  readonly url: string;
  /** hos_seclog_writer: the P7 security-event writer (API and workers). */
  readonly seclogUrl: string | null;
  /** hos_worker: event consumers, workflows, purge jobs. */
  readonly workerUrl: string | null;
  /** hos_relay: outbox relay, local queue, scheduler due-listing. */
  readonly relayUrl: string | null;
  /** hos_monitor: integrity and catalog checks (E-46(4)). */
  readonly monitorUrl: string | null;
  /** hos_invalidation_reader: the cross-instance cache-invalidation feed (CX-19). Without it caches are bypassed. */
  readonly invalidationUrl: string | null;
  /** hos_seclog_reader: the security-log operations interface (map §7.2 "Reading"). */
  readonly seclogReaderUrl: string | null;
  readonly poolMax: number;
  /** Maximum time to obtain a connection from the server. */
  readonly connectTimeoutMs: number;
  /** Server-side `statement_timeout` applied to every pooled connection (protective safeguard). */
  readonly statementTimeoutMs: number;
  /** Bound for one readiness probe; the probe's statement is cancelled by PostgreSQL after it. */
  readonly healthTimeoutMs: number;
  /** `lock_timeout` of every tenant transaction (F-21). */
  readonly lockTimeoutMs: number;
  /** Reported to PostgreSQL as `application_name`. Not read from the environment. */
  readonly applicationName: string;
}

export interface HealthConfig {
  /** How long a readiness result is reused before the database is probed again. 0 disables. */
  readonly cacheTtlMs: number;
}

export interface TrustedIssuerConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly realm: CellRealm;
  readonly jwksUrl?: string;
  readonly jwks?: { readonly keys: readonly Record<string, unknown>[] };
  /** The verified amr / acr values by which this issuer asserts MFA (closure item A). */
  readonly mfa?: { readonly amr?: readonly string[]; readonly acr?: readonly string[] };
  /** Where the audience is carried: `aud` (default) or `client_id`. */
  readonly audienceClaim?: 'aud' | 'client_id';
  /** Claims that must have exactly these values (for example `{"token_use": "access"}`). */
  readonly requiredClaims?: Readonly<Record<string, string>>;
}

export interface IdentityConfig {
  /** Trusted token issuers, each bound to one cell realm (CX-04). */
  readonly issuers: readonly TrustedIssuerConfig[];
  /** The Control Plane provisioning identity (CX-15), or null when provisioning is disabled. */
  readonly provisioning: { readonly issuer: string; readonly subject: string } | null;
  /** CX-19: evaluated grants are reused at most this long; changes invalidate them at once. */
  readonly grantsCacheTtlMs: number;
  /** Maximum age of the MFA authentication for privileged operations. */
  readonly mfaMaxAgeSeconds: number;
  /** Configuration cache lifetime; changes invalidate it on every instance through the feed. */
  readonly configCacheTtlMs: number;
  /** Feed polling interval and the maximum feed staleness before caches are bypassed. */
  readonly invalidationPollMs: number;
  readonly invalidationStaleAfterMs: number;
  /** Feed re-read window: longer than the longest transaction (statement timeout) plus clock skew. */
  readonly invalidationOverlapMs: number;
}

export interface SecurityConfig {
  /** Protective safeguards (D-013), not volume limits. */
  readonly rateLimitPerMinute: number;
  readonly bodyLimitBytes: number;
  /** Aggregation window of the security-event writer for unverified floods (map §7.2). */
  readonly seclogAggregationWindowMs: number;
  /** How often each writer instance reloads the durable full-fidelity rules (closure item D). */
  readonly seclogFidelityRefreshMs: number;
  /**
   * The security-operations credential issuer (map §7.2 "Reading", §1.2 C6 support grant), or null
   * when the security-log operations interface is disabled. Its tokens are accepted ONLY on the
   * security-log routes; it can never be a tenant issuer. Provisional grant contract: the Control
   * Plane–cell contract specification (CX-16) is not yet written.
   */
  readonly securityOps: {
    readonly issuer: TrustedIssuerConfig;
    /** Maximum lifetime (exp - iat) of a security-operations grant token. */
    readonly maxGrantSeconds: number;
  } | null;
}

export interface StorageConfig {
  /** Local encrypted secret store (development and tests only; production uses AWS Secrets Manager). */
  readonly localSecretsDir: string | null;
  readonly localSecretsKey: string | null;
  /** Local encrypted document storage (development and tests only; production uses S3 with KMS). */
  readonly documentStorageDir: string | null;
  readonly documentEncryptionKey: string | null;
  /** Allow plain-HTTP connector endpoints (never in production). */
  readonly allowInsecureIntegrationHttp: boolean;
  /** Maximum size of one uploaded document version (protective safeguard). */
  readonly documentMaxBytes: number;
  /** Access-request exports (closure item B). Defaults are configurable, not legal values (U-013). */
  readonly dataExport: {
    readonly maxBytes: number;
    readonly ttlSeconds: number;
    readonly leaseMs: number;
    readonly maxAttempts: number;
    readonly maxPagesPerModule: number;
  };
}

/**
 * AWS adapters (closure items E-H). Each adapter is OFF unless selected; selecting one needs a
 * region. No adapter creates buckets, keys, queues or secrets: those are provisioned separately
 * (D-025) and only referenced here. Credentials come from the SDK default provider chain (task or
 * instance role); none are configured or logged here.
 */
export interface AwsConfig {
  readonly region: string | null;
  /** Endpoint override (local test doubles, or a VPC endpoint URL); https only in production. */
  readonly endpoint: string | null;
  readonly maxAttempts: number;
  readonly connectTimeoutMs: number;
  readonly requestTimeoutMs: number;
  /** E: P5 document storage in S3 with SSE-KMS (HOS_DOCUMENT_STORAGE=s3). */
  readonly documents: {
    readonly bucket: string;
    readonly prefix: string;
    readonly kmsKeyId: string;
  } | null;
  /** F: P3 queues on SQS FIFO (HOS_QUEUE_ADAPTER=sqs). */
  readonly queue: { readonly queueUrlPrefix: string; readonly waitTimeSeconds: number } | null;
  /** G: P4 connector secrets in Secrets Manager (HOS_SECRET_STORE=aws). */
  readonly secrets: {
    readonly namePrefix: string;
    readonly kmsKeyId: string | null;
    readonly recoveryWindowDays: number;
  } | null;
  /** H: structured logs to CloudWatch Logs (HOS_LOG_SINK=cloudwatch), in addition to stdout. */
  readonly logs: { readonly group: string; readonly stream: string } | null;
}

/** H: OpenTelemetry-compatible trace export (OTLP/HTTP JSON). Off unless an endpoint is set. */
export interface TracingConfig {
  readonly otlpTracesEndpoint: string | null;
  readonly sampleRatio: number;
}

export interface OpsConfig {
  /** Operations port for metrics and diagnostics (P6). 0 disables it. Never exposed to hotel staff. */
  readonly port: number;
  readonly host: string;
}

export interface AppConfig {
  readonly nodeEnv: NodeEnvironment;
  readonly host: string;
  readonly port: number;
  readonly buildVersion: string;
  /** This cell's ID (D-019). Required by every process (requireSettings). */
  readonly cellId: string | null;
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly database: DatabaseConfig;
  readonly health: HealthConfig;
  readonly identity: IdentityConfig;
  readonly security: SecurityConfig;
  readonly ops: OpsConfig;
  readonly storage: StorageConfig;
  readonly aws: AwsConfig;
  readonly tracing: TracingConfig;
}

export class ConfigValidationError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid HOS API configuration:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigValidationError';
  }
}

type Env = Readonly<Record<string, string | undefined>>;

const NODE_ENVIRONMENTS: readonly NodeEnvironment[] = ['development', 'test', 'production'];
const REALMS: readonly CellRealm[] = ['hotel_employee', 'guest', 'machine'];
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

function integer(
  env: Env,
  name: string,
  fallback: number,
  min: number,
  max: number,
  problems: string[],
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${name} must be an integer from ${min} to ${max}`);
    return fallback;
  }
  return value;
}

function nodeEnvironment(env: Env, problems: string[]): NodeEnvironment | undefined {
  const raw = env.NODE_ENV?.trim() ?? '';
  if (raw === '') {
    problems.push(`NODE_ENV is required (one of: ${NODE_ENVIRONMENTS.join(', ')})`);
    return undefined;
  }
  const value = NODE_ENVIRONMENTS.find((candidate) => candidate === raw);
  if (value === undefined)
    problems.push(`NODE_ENV must be one of: ${NODE_ENVIRONMENTS.join(', ')}`);
  return value;
}

function postgresUrl(env: Env, name: string, required: boolean, problems: string[]): string | null {
  const raw = env[name]?.trim() ?? '';
  if (raw === '') {
    if (required) problems.push(`${name} is required`);
    return required ? '' : null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    problems.push(`${name} must be a valid URL`);
    return required ? '' : null;
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    problems.push(`${name} must use the postgres:// or postgresql:// scheme`);
  }
  if (parsed.hostname === '' || parsed.pathname.length <= 1)
    problems.push(`${name} must include a host and a database name`);
  return raw;
}

function issuers(env: Env, problems: string[]): TrustedIssuerConfig[] {
  const raw = env.HOS_IDENTITY_ISSUERS?.trim() ?? '';
  if (raw === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    problems.push('HOS_IDENTITY_ISSUERS must be a JSON array');
    return [];
  }
  if (!Array.isArray(parsed)) {
    problems.push('HOS_IDENTITY_ISSUERS must be a JSON array');
    return [];
  }
  const result: TrustedIssuerConfig[] = [];
  parsed.forEach((item: unknown, index) => {
    const entry = item as Partial<TrustedIssuerConfig> & Record<string, unknown>;
    const ok =
      typeof entry.issuer === 'string' &&
      entry.issuer !== '' &&
      typeof entry.audience === 'string' &&
      entry.audience !== '' &&
      REALMS.includes(entry.realm as CellRealm) &&
      ((typeof entry.jwksUrl === 'string' && entry.jwksUrl.startsWith('https://')) ||
        (typeof entry.jwks === 'object' &&
          entry.jwks !== null &&
          Array.isArray((entry.jwks as { keys?: unknown }).keys)));
    if (!ok) {
      problems.push(
        `HOS_IDENTITY_ISSUERS[${index}] needs issuer, audience, a cell realm and an https jwksUrl or an inline jwks`,
      );
      return;
    }
    const keys = entry.jwks?.keys ?? [];
    if (keys.some((key) => typeof key === 'object' && key !== null && ('d' in key || 'k' in key))) {
      problems.push(`HOS_IDENTITY_ISSUERS[${index}] must contain public keys only`);
      return;
    }
    result.push({
      issuer: entry.issuer,
      audience: entry.audience,
      realm: entry.realm as CellRealm,
      ...(entry.jwksUrl !== undefined ? { jwksUrl: entry.jwksUrl } : {}),
      ...(entry.jwks !== undefined ? { jwks: entry.jwks } : {}),
      ...(mfaValues(entry.mfa, `HOS_IDENTITY_ISSUERS[${index}]`, problems) ?? {}),
      ...claimChecks(entry, `HOS_IDENTITY_ISSUERS[${index}]`, problems),
    });
  });
  return result;
}

/** HOS_SECURITY_OPS_ISSUER: one issuer object; MFA values are mandatory (every read is privileged). */
function securityOpsIssuer(
  env: Env,
  tenantIssuers: readonly TrustedIssuerConfig[],
  provisioningIssuer: string,
  problems: string[],
): TrustedIssuerConfig | null {
  const raw = env.HOS_SECURITY_OPS_ISSUER?.trim() ?? '';
  if (raw === '') return null;
  let entry: Partial<TrustedIssuerConfig> & Record<string, unknown>;
  try {
    entry = JSON.parse(raw) as typeof entry;
  } catch {
    problems.push('HOS_SECURITY_OPS_ISSUER must be a JSON object');
    return null;
  }
  const keys = (entry.jwks as { keys?: unknown } | undefined)?.keys;
  if (
    typeof entry !== 'object' ||
    entry === null ||
    typeof entry.issuer !== 'string' ||
    entry.issuer === '' ||
    typeof entry.audience !== 'string' ||
    entry.audience === '' ||
    !(
      (typeof entry.jwksUrl === 'string' && entry.jwksUrl.startsWith('https://')) ||
      Array.isArray(keys)
    )
  ) {
    problems.push(
      'HOS_SECURITY_OPS_ISSUER needs issuer, audience and an https jwksUrl or an inline jwks',
    );
    return null;
  }
  if (
    Array.isArray(keys) &&
    keys.some(
      (key: unknown) => typeof key === 'object' && key !== null && ('d' in key || 'k' in key),
    )
  ) {
    problems.push('HOS_SECURITY_OPS_ISSUER must contain public keys only');
    return null;
  }
  if (entry.issuer === provisioningIssuer || tenantIssuers.some((i) => i.issuer === entry.issuer)) {
    problems.push('HOS_SECURITY_OPS_ISSUER must differ from every tenant and provisioning issuer');
    return null;
  }
  if (entry.mfa === undefined) {
    problems.push('HOS_SECURITY_OPS_ISSUER.mfa is required (security-log access always needs MFA)');
    return null;
  }
  const mfa = mfaValues(entry.mfa, 'HOS_SECURITY_OPS_ISSUER', problems);
  if (mfa === undefined) return null;
  return {
    issuer: entry.issuer,
    audience: entry.audience,
    realm: 'machine',
    ...(entry.jwksUrl !== undefined ? { jwksUrl: entry.jwksUrl } : {}),
    ...(entry.jwks !== undefined ? { jwks: entry.jwks } : {}),
    ...mfa,
    ...claimChecks(entry, 'HOS_SECURITY_OPS_ISSUER', problems),
  };
}

/** Optional per-issuer claim checks: the audience claim and exact required claim values. */
function claimChecks(
  entry: Record<string, unknown>,
  label: string,
  problems: string[],
): Pick<TrustedIssuerConfig, 'audienceClaim' | 'requiredClaims'> {
  const out: { audienceClaim?: 'aud' | 'client_id'; requiredClaims?: Record<string, string> } = {};
  if (entry.audienceClaim !== undefined) {
    if (entry.audienceClaim !== 'aud' && entry.audienceClaim !== 'client_id')
      problems.push(`${label}.audienceClaim must be "aud" or "client_id"`);
    else out.audienceClaim = entry.audienceClaim;
  }
  if (entry.requiredClaims !== undefined) {
    const value = entry.requiredClaims;
    const RESERVED = ['iss', 'sub', 'aud', 'exp', 'nbf', 'iat', 'client_id'];
    const valid =
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.keys(value).length > 0 &&
      Object.keys(value).length <= 10 &&
      Object.entries(value).every(
        ([k, v]) =>
          /^[a-z][a-z0-9_:]{0,63}$/.test(k) &&
          !RESERVED.includes(k) &&
          typeof v === 'string' &&
          v.length > 0 &&
          v.length <= 200,
      );
    if (!valid)
      problems.push(
        `${label}.requiredClaims must map 1 to 10 non-reserved claim names to non-empty strings`,
      );
    else out.requiredClaims = value as Record<string, string>;
  }
  return out;
}

function httpUrl(
  env: Env,
  name: string,
  nodeEnv: NodeEnvironment | undefined,
  problems: string[],
): string | null {
  const raw = env[name]?.trim() ?? '';
  if (raw === '') return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    problems.push(`${name} must be a URL`);
    return null;
  }
  if (url.username !== '' || url.password !== '' || url.search !== '') {
    problems.push(`${name} must not contain credentials or a query string`);
    return null;
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && nodeEnv !== 'production')) {
    problems.push(
      `${name} must use https${nodeEnv === 'production' ? '' : ' (http only outside production)'}`,
    );
    return null;
  }
  return url.toString().replace(/\/$/, '');
}

function ratio(env: Env, name: string, fallback: number, problems: string[]): number {
  const raw = env[name]?.trim() ?? '';
  if (raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    problems.push(`${name} must be a number between 0 and 1`);
    return fallback;
  }
  return value;
}

function choice<T extends string>(
  env: Env,
  name: string,
  values: readonly T[],
  fallback: T,
  problems: string[],
): T {
  const raw = env[name]?.trim() ?? '';
  if (raw === '') return fallback;
  const found = values.find((v) => v === raw);
  if (found === undefined) problems.push(`${name} must be one of: ${values.join(', ')}`);
  return found ?? fallback;
}

function named(
  env: Env,
  name: string,
  pattern: RegExp,
  problems: string[],
  required: boolean,
): string {
  const raw = env[name]?.trim() ?? '';
  if (raw === '') {
    if (required) problems.push(`${name} is required`);
    return '';
  }
  if (!pattern.test(raw)) problems.push(`${name} has an invalid format`);
  return raw;
}

function aws(env: Env, nodeEnv: NodeEnvironment | undefined, problems: string[]): AwsConfig {
  const documents = choice(env, 'HOS_DOCUMENT_STORAGE', ['local', 's3'], 'local', problems);
  const queue = choice(env, 'HOS_QUEUE_ADAPTER', ['postgres', 'sqs'], 'postgres', problems);
  const secrets = choice(env, 'HOS_SECRET_STORE', ['local', 'aws'], 'local', problems);
  const logs = choice(env, 'HOS_LOG_SINK', ['stdout', 'cloudwatch'], 'stdout', problems);
  const anyAws =
    documents === 's3' || queue === 'sqs' || secrets === 'aws' || logs === 'cloudwatch';
  const region = named(env, 'AWS_REGION', /^[a-z]{2}(-gov)?-[a-z]+-\d$/, problems, anyAws);
  const kmsKey =
    /^(arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:(key|alias)\/[A-Za-z0-9/_-]+|alias\/[A-Za-z0-9/_-]+|[0-9a-f-]{36})$/;
  const prefix = /^([A-Za-z0-9_-]+\/)*$/;
  return {
    region: region === '' ? null : region,
    endpoint: httpUrl(env, 'HOS_AWS_ENDPOINT_URL', nodeEnv, problems),
    maxAttempts: integer(env, 'AWS_MAX_ATTEMPTS', 3, 1, 10, problems),
    connectTimeoutMs: integer(env, 'AWS_CONNECT_TIMEOUT_MS', 2_000, 100, 30_000, problems),
    requestTimeoutMs: integer(env, 'AWS_REQUEST_TIMEOUT_MS', 10_000, 500, 120_000, problems),
    documents:
      documents === 's3'
        ? {
            bucket: named(
              env,
              'S3_DOCUMENT_BUCKET',
              /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
              problems,
              true,
            ),
            prefix: named(env, 'S3_DOCUMENT_PREFIX', prefix, problems, false),
            kmsKeyId: named(env, 'S3_DOCUMENT_KMS_KEY_ID', kmsKey, problems, true),
          }
        : null,
    queue:
      queue === 'sqs'
        ? {
            queueUrlPrefix: named(
              env,
              'SQS_QUEUE_URL_PREFIX',
              /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/\d{12}\/[A-Za-z0-9_-]*$|^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/\d{12}\/[A-Za-z0-9_-]*$/,
              problems,
              true,
            ),
            waitTimeSeconds: integer(env, 'SQS_WAIT_TIME_SECONDS', 1, 0, 20, problems),
          }
        : null,
    secrets:
      secrets === 'aws'
        ? {
            namePrefix: named(
              env,
              'SECRETS_MANAGER_NAME_PREFIX',
              /^[A-Za-z0-9/_+=.@-]{1,200}\/$/,
              problems,
              true,
            ),
            kmsKeyId: named(env, 'SECRETS_MANAGER_KMS_KEY_ID', kmsKey, problems, false) || null,
            recoveryWindowDays: integer(
              env,
              'SECRETS_MANAGER_RECOVERY_WINDOW_DAYS',
              7,
              7,
              30,
              problems,
            ),
          }
        : null,
    logs:
      logs === 'cloudwatch'
        ? {
            group: named(env, 'CLOUDWATCH_LOG_GROUP', /^[A-Za-z0-9_\-/.#]{1,512}$/, problems, true),
            stream: named(env, 'CLOUDWATCH_LOG_STREAM', /^[^:*]{1,512}$/, problems, true),
          }
        : null,
  };
}

function key32(env: Env, name: string, problems: string[]): string | null {
  const raw = env[name]?.trim() ?? '';
  if (raw === '') return null;
  if (Buffer.from(raw, 'base64').length !== 32)
    problems.push(`${name} must be 32 bytes, base64-encoded`);
  return raw;
}

function storage(
  env: Env,
  nodeEnv: NodeEnvironment | undefined,
  problems: string[],
): StorageConfig {
  const localSecretsDir = env.HOS_LOCAL_SECRETS_DIR?.trim() || null;
  const documentStorageDir = env.HOS_DOCUMENT_STORAGE_DIR?.trim() || null;
  if (nodeEnv === 'production' && (localSecretsDir !== null || documentStorageDir !== null)) {
    problems.push('local secret and document stores are not allowed in production');
  }
  const insecure = env.INTEGRATION_ALLOW_INSECURE_HTTP?.trim() === 'true';
  if (nodeEnv === 'production' && insecure)
    problems.push('INTEGRATION_ALLOW_INSECURE_HTTP is not allowed in production');
  const localSecretsKey = key32(env, 'HOS_LOCAL_SECRETS_KEY', problems);
  const documentEncryptionKey = key32(env, 'HOS_DOCUMENT_ENCRYPTION_KEY', problems);
  if ((localSecretsDir === null) !== (localSecretsKey === null))
    problems.push('HOS_LOCAL_SECRETS_DIR and HOS_LOCAL_SECRETS_KEY must be set together');
  if ((documentStorageDir === null) !== (documentEncryptionKey === null))
    problems.push('HOS_DOCUMENT_STORAGE_DIR and HOS_DOCUMENT_ENCRYPTION_KEY must be set together');
  return {
    localSecretsDir,
    localSecretsKey,
    documentStorageDir,
    documentEncryptionKey,
    allowInsecureIntegrationHttp: insecure && nodeEnv !== 'production',
    documentMaxBytes: integer(env, 'DOCUMENT_MAX_BYTES', 10_485_760, 1_024, 104_857_600, problems),
    dataExport: {
      maxBytes: integer(env, 'DATA_EXPORT_MAX_BYTES', 52_428_800, 1_024, 1_073_741_824, problems),
      ttlSeconds: integer(env, 'DATA_EXPORT_TTL_SECONDS', 259_200, 60, 2_592_000, problems),
      leaseMs: integer(env, 'DATA_EXPORT_LEASE_MS', 300_000, 1_000, 3_600_000, problems),
      maxAttempts: integer(env, 'DATA_EXPORT_MAX_ATTEMPTS', 3, 1, 20, problems),
      maxPagesPerModule: integer(
        env,
        'DATA_EXPORT_MAX_PAGES_PER_MODULE',
        10_000,
        1,
        1_000_000,
        problems,
      ),
    },
  };
}

function mfaValues(
  raw: unknown,
  label: string,
  problems: string[],
): { mfa: { amr?: string[]; acr?: string[] } } | undefined {
  if (raw === undefined) return undefined;
  const value = raw as { amr?: unknown; acr?: unknown };
  const list = (v: unknown) =>
    Array.isArray(v) &&
    v.length > 0 &&
    v.every((x) => typeof x === 'string' && /^[A-Za-z0-9:._/-]{1,200}$/.test(x));
  if (
    typeof raw !== 'object' ||
    raw === null ||
    (value.amr !== undefined && !list(value.amr)) ||
    (value.acr !== undefined && !list(value.acr)) ||
    (value.amr === undefined && value.acr === undefined)
  ) {
    problems.push(`${label}.mfa needs non-empty amr and/or acr string lists`);
    return undefined;
  }
  return {
    mfa: {
      ...(value.amr !== undefined ? { amr: value.amr as string[] } : {}),
      ...(value.acr !== undefined ? { acr: value.acr as string[] } : {}),
    },
  };
}

function deepFreeze<T extends object>(value: T): T {
  for (const nested of Object.values(value)) {
    if (typeof nested === 'object' && nested !== null && !Object.isFrozen(nested))
      deepFreeze(nested as object);
  }
  return Object.freeze(value);
}

export function loadConfig(env: Env): AppConfig {
  const problems: string[] = [];

  const nodeEnv = nodeEnvironment(env, problems);
  // Port 0 (an ephemeral port) is only meaningful for automated tests.
  const minPort = nodeEnv === 'test' ? 0 : 1;
  const port = integer(env, 'PORT', 3000, minPort, 65_535, problems);
  const databaseUrl = postgresUrl(env, 'DATABASE_URL', true, problems) ?? '';
  const poolMax = integer(env, 'DB_POOL_MAX', 10, 1, 10_000, problems);
  const connectTimeoutMs = integer(env, 'DB_CONNECT_TIMEOUT_MS', 5_000, 1, 600_000, problems);
  const statementTimeoutMs = integer(
    env,
    'DB_STATEMENT_TIMEOUT_MS',
    30_000,
    1,
    3_600_000,
    problems,
  );
  const healthTimeoutMs = integer(env, 'DB_HEALTH_TIMEOUT_MS', 2_000, 1, 60_000, problems);
  const cacheTtlMs = integer(env, 'HEALTH_CACHE_TTL_MS', 2_000, 0, 60_000, problems);

  const cellRaw = env.HOS_CELL_ID?.trim() ?? '';
  if (cellRaw !== '' && !/^[a-z0-9-]{1,64}$/.test(cellRaw))
    problems.push('HOS_CELL_ID must be 1-64 lowercase letters, digits or hyphens');
  const logLevelRaw = env.LOG_LEVEL?.trim() ?? '';
  const logLevel = LOG_LEVELS.find((level) => level === logLevelRaw) ?? 'info';
  if (logLevelRaw !== '' && logLevel !== logLevelRaw)
    problems.push(`LOG_LEVEL must be one of: ${LOG_LEVELS.join(', ')}`);

  const provisioningIssuer = env.HOS_PROVISIONING_ISSUER?.trim() ?? '';
  const provisioningSubject = env.HOS_PROVISIONING_SUBJECT?.trim() ?? '';
  if ((provisioningIssuer === '') !== (provisioningSubject === '')) {
    problems.push('HOS_PROVISIONING_ISSUER and HOS_PROVISIONING_SUBJECT must be set together');
  }

  const trustedIssuers = issuers(env, problems);

  const config: AppConfig = {
    nodeEnv: nodeEnv ?? 'production',
    host: env.HOST?.trim() || '127.0.0.1',
    port,
    buildVersion: env.HOS_BUILD_VERSION?.trim() || 'development',
    cellId: cellRaw === '' ? null : cellRaw,
    logLevel,
    database: {
      url: databaseUrl,
      seclogUrl: postgresUrl(env, 'SECLOG_DATABASE_URL', false, problems),
      workerUrl: postgresUrl(env, 'WORKER_DATABASE_URL', false, problems),
      relayUrl: postgresUrl(env, 'RELAY_DATABASE_URL', false, problems),
      monitorUrl: postgresUrl(env, 'MONITOR_DATABASE_URL', false, problems),
      invalidationUrl: postgresUrl(env, 'INVALIDATION_DATABASE_URL', false, problems),
      seclogReaderUrl: postgresUrl(env, 'SECLOG_READER_DATABASE_URL', false, problems),
      poolMax,
      connectTimeoutMs,
      statementTimeoutMs,
      healthTimeoutMs,
      lockTimeoutMs: integer(env, 'DB_LOCK_TIMEOUT_MS', 5_000, 1, 600_000, problems),
      applicationName: 'hos-api',
    },
    health: { cacheTtlMs },
    identity: {
      issuers: trustedIssuers,
      provisioning:
        provisioningIssuer === '' || provisioningSubject === ''
          ? null
          : { issuer: provisioningIssuer, subject: provisioningSubject },
      grantsCacheTtlMs: integer(env, 'IAM_GRANTS_CACHE_TTL_MS', 15_000, 0, 300_000, problems),
      mfaMaxAgeSeconds: integer(env, 'IAM_MFA_MAX_AGE_SECONDS', 43_200, 60, 604_800, problems),
      configCacheTtlMs: integer(env, 'CONFIG_CACHE_TTL_MS', 10_000, 0, 300_000, problems),
      invalidationPollMs: integer(env, 'INVALIDATION_POLL_MS', 1_000, 50, 60_000, problems),
      invalidationStaleAfterMs: integer(
        env,
        'INVALIDATION_STALE_AFTER_MS',
        5_000,
        100,
        300_000,
        problems,
      ),
      invalidationOverlapMs: integer(
        env,
        'INVALIDATION_OVERLAP_MS',
        60_000,
        1_000,
        3_600_000,
        problems,
      ),
    },
    security: {
      rateLimitPerMinute: integer(env, 'RATE_LIMIT_PER_MINUTE', 600, 1, 1_000_000, problems),
      bodyLimitBytes: integer(
        env,
        'HTTP_BODY_LIMIT_BYTES',
        1_048_576,
        1_024,
        104_857_600,
        problems,
      ),
      seclogAggregationWindowMs: integer(
        env,
        'SECLOG_AGGREGATION_WINDOW_MS',
        10_000,
        100,
        600_000,
        problems,
      ),
      seclogFidelityRefreshMs: integer(
        env,
        'SECLOG_FIDELITY_REFRESH_MS',
        2_000,
        50,
        60_000,
        problems,
      ),
      securityOps: (() => {
        const issuer = securityOpsIssuer(env, trustedIssuers, provisioningIssuer, problems);
        return issuer === null
          ? null
          : {
              issuer,
              maxGrantSeconds: integer(
                env,
                'SECURITY_OPS_MAX_GRANT_SECONDS',
                3_600,
                60,
                14_400,
                problems,
              ),
            };
      })(),
    },
    ops: {
      port: integer(env, 'OPS_PORT', 0, 0, 65_535, problems),
      host: env.OPS_HOST?.trim() || '127.0.0.1',
    },
    storage: storage(env, nodeEnv, problems),
    aws: aws(env, nodeEnv, problems),
    tracing: {
      otlpTracesEndpoint: httpUrl(env, 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', nodeEnv, problems),
      sampleRatio: ratio(env, 'OTEL_TRACES_SAMPLE_RATIO', 1, problems),
    },
  };
  if (config.aws.documents !== null && config.storage.documentStorageDir !== null) {
    problems.push('HOS_DOCUMENT_STORAGE=s3 cannot be combined with HOS_DOCUMENT_STORAGE_DIR');
  }
  if (config.aws.secrets !== null && config.storage.localSecretsDir !== null) {
    problems.push('HOS_SECRET_STORE=aws cannot be combined with HOS_LOCAL_SECRETS_DIR');
  }

  if (config.security.securityOps !== null && config.database.seclogReaderUrl === null) {
    problems.push('HOS_SECURITY_OPS_ISSUER requires SECLOG_READER_DATABASE_URL');
  }
  if (problems.length > 0) throw new ConfigValidationError(problems);
  return deepFreeze(config);
}

/** Each process states what it needs; missing settings stop it at start-up (fail closed). */
export function requireSettings(
  config: AppConfig,
  needs: readonly ('cellId' | 'seclogUrl' | 'workerUrl' | 'relayUrl' | 'monitorUrl' | 'issuers')[],
): void {
  const problems: string[] = [];
  for (const need of needs) {
    switch (need) {
      case 'cellId':
        if (config.cellId === null) problems.push('HOS_CELL_ID is required');
        break;
      case 'issuers':
        if (config.identity.issuers.length === 0)
          problems.push('HOS_IDENTITY_ISSUERS must configure at least one trusted issuer');
        break;
      case 'seclogUrl':
        if (config.database.seclogUrl === null) problems.push('SECLOG_DATABASE_URL is required');
        break;
      case 'workerUrl':
        if (config.database.workerUrl === null) problems.push('WORKER_DATABASE_URL is required');
        break;
      case 'relayUrl':
        if (config.database.relayUrl === null) problems.push('RELAY_DATABASE_URL is required');
        break;
      case 'monitorUrl':
        if (config.database.monitorUrl === null) problems.push('MONITOR_DATABASE_URL is required');
        break;
    }
  }
  if (problems.length > 0) throw new ConfigValidationError(problems);
}
