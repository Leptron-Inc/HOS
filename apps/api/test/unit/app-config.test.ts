import { describe, expect, it } from 'vitest';
import { ConfigValidationError, loadConfig } from '../../src/config/app-config.js';

const base = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgres://user:s3cret@db.example.internal:5432/hos',
};

function problemsOf(env: Record<string, string>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error: unknown) {
    if (error instanceof ConfigValidationError) return error.problems;
    throw error;
  }
  throw new Error('expected a ConfigValidationError');
}

describe('loadConfig', () => {
  it('applies documented defaults', () => {
    expect(loadConfig(base)).toEqual({
      nodeEnv: 'development',
      host: '127.0.0.1',
      port: 3000,
      buildVersion: 'development',
      cellId: null,
      logLevel: 'info',
      database: {
        url: base.DATABASE_URL,
        seclogUrl: null,
        workerUrl: null,
        relayUrl: null,
        monitorUrl: null,
        invalidationUrl: null,
        seclogReaderUrl: null,
        poolMax: 10,
        connectTimeoutMs: 5000,
        statementTimeoutMs: 30000,
        healthTimeoutMs: 2000,
        lockTimeoutMs: 5000,
        applicationName: 'hos-api',
      },
      health: { cacheTtlMs: 2000 },
      identity: {
        issuers: [],
        provisioning: null,
        grantsCacheTtlMs: 15000,
        mfaMaxAgeSeconds: 43200,
        configCacheTtlMs: 10000,
        invalidationPollMs: 1000,
        invalidationStaleAfterMs: 5000,
        invalidationOverlapMs: 60000,
      },
      security: {
        rateLimitPerMinute: 600,
        bodyLimitBytes: 1048576,
        seclogAggregationWindowMs: 10000,
        seclogFidelityRefreshMs: 2000,
        securityOps: null,
      },
      ops: { port: 0, host: '127.0.0.1' },
      storage: {
        localSecretsDir: null,
        localSecretsKey: null,
        documentStorageDir: null,
        documentEncryptionKey: null,
        allowInsecureIntegrationHttp: false,
        documentMaxBytes: 10485760,
        dataExport: {
          maxBytes: 52428800,
          ttlSeconds: 259200,
          leaseMs: 300000,
          maxAttempts: 3,
          maxPagesPerModule: 10000,
        },
      },
      aws: {
        region: null,
        endpoint: null,
        maxAttempts: 3,
        connectTimeoutMs: 2000,
        requestTimeoutMs: 10000,
        documents: null,
        queue: null,
        secrets: null,
        logs: null,
      },
      tracing: { otlpTracesEndpoint: null, sampleRatio: 1 },
    });
  });

  it('reads explicit values', () => {
    const config = loadConfig({
      ...base,
      NODE_ENV: 'production',
      HOST: '0.0.0.0',
      PORT: '8080',
      DB_POOL_MAX: '25',
      DB_STATEMENT_TIMEOUT_MS: '15000',
      DB_HEALTH_TIMEOUT_MS: '1000',
      HEALTH_CACHE_TTL_MS: '0',
      HOS_BUILD_VERSION: 'abc123',
    });
    expect(config.nodeEnv).toBe('production');
    expect(config.host).toBe('0.0.0.0');
    expect(config.port).toBe(8080);
    expect(config.database.poolMax).toBe(25);
    expect(config.database.statementTimeoutMs).toBe(15000);
    expect(config.database.healthTimeoutMs).toBe(1000);
    expect(config.health.cacheTtlMs).toBe(0);
    expect(config.buildVersion).toBe('abc123');
  });

  it('requires NODE_ENV explicitly (never defaults to development)', () => {
    expect(problemsOf({ DATABASE_URL: base.DATABASE_URL })).toEqual([
      'NODE_ENV is required (one of: development, test, production)',
    ]);
  });

  it('requires DATABASE_URL and has no credential default', () => {
    expect(problemsOf({ NODE_ENV: 'development' })).toContain('DATABASE_URL is required');
  });

  it.each([
    ['not a URL', 'not a url'],
    ['a non-PostgreSQL scheme', 'mysql://user@host:3306/db'],
    ['a URL without a database name', 'postgres://user@host:5432/'],
  ])('rejects DATABASE_URL that is %s', (_label, url) => {
    expect(problemsOf({ NODE_ENV: 'development', DATABASE_URL: url }).length).toBeGreaterThan(0);
  });

  it('accepts PORT=0 only when NODE_ENV=test', () => {
    expect(loadConfig({ ...base, NODE_ENV: 'test', PORT: '0' }).port).toBe(0);
    expect(problemsOf({ ...base, NODE_ENV: 'production', PORT: '0' })).toEqual([
      'PORT must be an integer from 1 to 65535',
    ]);
    expect(problemsOf({ ...base, NODE_ENV: 'development', PORT: '0' })).toEqual([
      'PORT must be an integer from 1 to 65535',
    ]);
  });

  it('reports every problem at once', () => {
    expect(problemsOf({ NODE_ENV: 'staging', PORT: '70000', DB_POOL_MAX: '0' })).toEqual([
      'NODE_ENV must be one of: development, test, production',
      'PORT must be an integer from 1 to 65535',
      'DATABASE_URL is required',
      'DB_POOL_MAX must be an integer from 1 to 10000',
    ]);
  });

  it('deep-freezes the configuration', () => {
    const config = loadConfig(base);
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.database)).toBe(true);
    expect(Object.isFrozen(config.health)).toBe(true);
    expect(() => {
      (config.database as { url: string }).url = 'postgres://attacker@evil/db';
    }).toThrow(TypeError);
  });

  it('never echoes configuration values (which may hold secrets) in errors', () => {
    let message = '';
    try {
      loadConfig({ ...base, DB_POOL_MAX: 'many' });
    } catch (caught: unknown) {
      message = caught instanceof Error ? caught.message : '';
    }
    expect(message).toContain('DB_POOL_MAX');
    expect(message).not.toContain('s3cret');
    expect(message).not.toContain('many');
  });

  describe('AWS adapters (closure items E-H)', () => {
    it('are off by default; selecting one requires a region and its resources by reference', () => {
      expect(problemsOf({ ...base, HOS_DOCUMENT_STORAGE: 's3' })).toEqual(
        expect.arrayContaining([
          'AWS_REGION is required',
          'S3_DOCUMENT_BUCKET is required',
          'S3_DOCUMENT_KMS_KEY_ID is required',
        ]),
      );
      expect(problemsOf({ ...base, HOS_QUEUE_ADAPTER: 'sqs', AWS_REGION: 'eu-west-1' })).toContain(
        'SQS_QUEUE_URL_PREFIX is required',
      );
      expect(problemsOf({ ...base, HOS_SECRET_STORE: 'vault' })).toContain(
        'HOS_SECRET_STORE must be one of: local, aws',
      );
    });

    it('accepts a complete production configuration', () => {
      const config = loadConfig({
        ...base,
        NODE_ENV: 'production',
        AWS_REGION: 'eu-west-1',
        HOS_DOCUMENT_STORAGE: 's3',
        S3_DOCUMENT_BUCKET: 'hos-cell-1-documents',
        S3_DOCUMENT_PREFIX: 'documents/',
        S3_DOCUMENT_KMS_KEY_ID:
          'arn:aws:kms:eu-west-1:123456789012:key/0a1b2c3d-1111-2222-3333-444455556666',
        HOS_QUEUE_ADAPTER: 'sqs',
        SQS_QUEUE_URL_PREFIX: 'https://sqs.eu-west-1.amazonaws.com/123456789012/hos-cell-1-',
        HOS_SECRET_STORE: 'aws',
        SECRETS_MANAGER_NAME_PREFIX: 'hos/cell-1/connectors/',
        HOS_LOG_SINK: 'cloudwatch',
        CLOUDWATCH_LOG_GROUP: '/hos/cell-1/api',
        CLOUDWATCH_LOG_STREAM: 'api',
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'https://collector.internal:4318/v1/traces',
      });
      expect(config.aws.documents?.bucket).toBe('hos-cell-1-documents');
      expect(config.aws.queue?.queueUrlPrefix).toContain('hos-cell-1-');
      expect(config.tracing.otlpTracesEndpoint).toBe('https://collector.internal:4318/v1/traces');
    });

    it('refuses plain-http endpoints in production, credentials in URLs, and mixed local/AWS stores', () => {
      const production = { ...base, NODE_ENV: 'production' };
      expect(
        problemsOf({
          ...production,
          OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://collector:4318/v1/traces',
        }),
      ).toContain('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT must use https');
      expect(
        problemsOf({ ...base, HOS_AWS_ENDPOINT_URL: 'https://user:pw@example.com' }),
      ).toContain('HOS_AWS_ENDPOINT_URL must not contain credentials or a query string');
      expect(
        problemsOf({
          ...base,
          AWS_REGION: 'eu-west-1',
          HOS_SECRET_STORE: 'aws',
          SECRETS_MANAGER_NAME_PREFIX: 'hos/c/',
          HOS_LOCAL_SECRETS_DIR: '/tmp/x',
          HOS_LOCAL_SECRETS_KEY: Buffer.alloc(32).toString('base64'),
        }),
      ).toContain('HOS_SECRET_STORE=aws cannot be combined with HOS_LOCAL_SECRETS_DIR');
    });
  });

  describe('security-operations issuer (closure item D)', () => {
    const jwks = { keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }] };
    const ops = (extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        issuer: 'https://ops.example',
        audience: 'cell',
        jwks,
        mfa: { amr: ['mfa'] },
        ...extra,
      });
    const reader = { SECLOG_READER_DATABASE_URL: 'postgres://r@db.example.internal:5432/hos' };

    it('accepts a distinct issuer with MFA values and a reader connection', () => {
      const config = loadConfig({ ...base, ...reader, HOS_SECURITY_OPS_ISSUER: ops() });
      expect(config.security.securityOps).toMatchObject({
        issuer: { realm: 'machine' },
        maxGrantSeconds: 3600,
      });
    });

    it('requires MFA values, the reader connection, public keys only and an issuer no tenant route trusts', () => {
      expect(
        problemsOf({ ...base, ...reader, HOS_SECURITY_OPS_ISSUER: ops({ mfa: undefined }) }),
      ).toContain('HOS_SECURITY_OPS_ISSUER.mfa is required (security-log access always needs MFA)');
      expect(problemsOf({ ...base, HOS_SECURITY_OPS_ISSUER: ops() })).toContain(
        'HOS_SECURITY_OPS_ISSUER requires SECLOG_READER_DATABASE_URL',
      );
      expect(
        problemsOf({
          ...base,
          ...reader,
          HOS_SECURITY_OPS_ISSUER: ops({ jwks: { keys: [{ kty: 'EC', d: 'private' }] } }),
        }),
      ).toContain('HOS_SECURITY_OPS_ISSUER must contain public keys only');
      expect(
        problemsOf({
          ...base,
          ...reader,
          HOS_SECURITY_OPS_ISSUER: ops(),
          HOS_IDENTITY_ISSUERS: JSON.stringify([
            { issuer: 'https://ops.example', audience: 'cell', realm: 'hotel_employee', jwks },
          ]),
        }),
      ).toContain('HOS_SECURITY_OPS_ISSUER must differ from every tenant and provisioning issuer');
    });
  });
});
