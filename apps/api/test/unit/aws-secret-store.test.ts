import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { awsClientOptions } from '../../src/kernel/aws/client-options.js';
import { DependencyUnavailableError } from '../../src/kernel/public.js';
import {
  AwsSecretStore,
  SecretAccessDeniedError,
  SecretNotFoundError,
  SecretValueInvalidError,
} from '../../src/modules/integration/aws-secret-store.js';
import {
  awsJsonError,
  startAwsDouble,
  TEST_CREDENTIALS,
  type AwsDouble,
} from '../support/aws-double.js';

/** Closure item G: the Secrets Manager adapter against a local test double (not AWS). */
const ORG_A = '0a100000-0000-7000-8000-00000000000a';
const ORG_B = '0a100000-0000-7000-8000-00000000000b';
let double: AwsDouble;
let store: AwsSecretStore;
const secrets = new Map<string, { versions: string[] }>();

beforeAll(async () => {
  double = await startAwsDouble();
  store = new AwsSecretStore(
    new SecretsManagerClient(
      awsClientOptions(
        {
          region: 'eu-west-1',
          endpoint: double.endpoint,
          maxAttempts: 2,
          connectTimeoutMs: 500,
          requestTimeoutMs: 1_000,
        },
        { credentials: TEST_CREDENTIALS },
      ),
    ),
    { namePrefix: 'hos/cell-1/connectors/', kmsKeyId: 'alias/hos-secrets', recoveryWindowDays: 7 },
  );
});
afterAll(async () => {
  await double.close();
});
beforeEach(() => {
  double.requests.length = 0;
  secrets.clear();
  double.handle((req) => {
    const input = req.json<Record<string, string>>();
    const name = input.Name ?? input.SecretId ?? '';
    switch (req.target ?? '') {
      case 'secretsmanager.CreateSecret':
        secrets.set(name, { versions: [input.SecretString ?? ''] });
        return {
          body: { ARN: `arn:aws:secretsmanager:eu-west-1:123456789012:secret:${name}`, Name: name },
        };
      case 'secretsmanager.GetSecretValue': {
        const s = secrets.get(name);
        return s === undefined
          ? awsJsonError('ResourceNotFoundException')
          : { body: { Name: name, SecretString: s.versions.at(-1) } };
      }
      case 'secretsmanager.PutSecretValue': {
        const s = secrets.get(name);
        if (s === undefined) return awsJsonError('ResourceNotFoundException');
        s.versions.push(input.SecretString ?? '');
        return { body: { Name: name } };
      }
      case 'secretsmanager.DeleteSecret':
        if (!secrets.delete(name)) return awsJsonError('ResourceNotFoundException');
        return { body: { Name: name } };
      default:
        return awsJsonError('InvalidRequestException');
    }
  });
});

describe('AwsSecretStore (test double)', () => {
  it('creates a tenant-bound secret under the prefix, encrypted with the configured key; the reference is opaque', async () => {
    const ref = await store.put(ORG_A, { api_key: 'very-secret-value' });
    expect(ref).toMatch(/^aws-sm:[A-Za-z0-9_-]{32}$/);
    const create = double.requests[0]?.json<Record<string, string>>();
    expect(create?.Name).toBe(`hos/cell-1/connectors/${ORG_A}/${ref.slice(7)}`);
    expect(create?.KmsKeyId).toBe('alias/hos-secrets');
    expect(create?.ClientRequestToken).toMatch(/^[0-9a-f-]{36}$/); // idempotent create
    expect(await store.get(ORG_A, ref)).toEqual({ api_key: 'very-secret-value' });
    expect(double.requests[1]?.json<Record<string, string>>().VersionStage).toBe('AWSCURRENT');
  });

  it('another organization cannot read the secret with the same reference', async () => {
    const ref = await store.put(ORG_A, { api_key: 'a' });
    await expect(store.get(ORG_B, ref)).rejects.toBeInstanceOf(SecretNotFoundError);
    await expect(store.get(ORG_A, 'local:not-an-aws-reference')).rejects.toBeInstanceOf(
      SecretNotFoundError,
    );
  });

  it('rotation keeps the reference: replace writes a new current version that reads return', async () => {
    const ref = await store.put(ORG_A, { api_key: 'v1' });
    await store.replace(ORG_A, ref, { api_key: 'v2' });
    expect(await store.get(ORG_A, ref)).toEqual({ api_key: 'v2' });
  });

  it('delete schedules deletion with a recovery window and is idempotent', async () => {
    const ref = await store.put(ORG_A, { api_key: 'a' });
    await store.delete(ORG_A, ref);
    expect(double.requests.at(-1)?.json<Record<string, unknown>>().RecoveryWindowInDays).toBe(7);
    await expect(store.delete(ORG_A, ref)).resolves.toBeUndefined();
  });

  it('maps missing secrets, permission errors, throttling and outages without leaking values', async () => {
    const ref = await store.put(ORG_A, { api_key: 'never-in-errors' });
    double.handle(() => awsJsonError('AccessDeniedException'));
    await expect(store.get(ORG_A, ref)).rejects.toBeInstanceOf(SecretAccessDeniedError);
    let calls = 0;
    double.handle(() => {
      calls += 1;
      return awsJsonError('ThrottlingException');
    });
    const throttled = await store.get(ORG_A, ref).catch((e: unknown) => e);
    expect(throttled).toBeInstanceOf(DependencyUnavailableError);
    expect(calls).toBe(2); // retried within the bound
    double.handle(() => ({ status: 503, body: '' }));
    await expect(store.replace(ORG_A, ref, { api_key: 'never-in-errors' })).rejects.toBeInstanceOf(
      DependencyUnavailableError,
    );
    double.handle(() => ({ hang: true }));
    const timedOut = await store.get(ORG_A, ref).catch((e: unknown) => e);
    expect(timedOut).toBeInstanceOf(DependencyUnavailableError);
    expect(String((timedOut as Error).message)).not.toContain('never-in-errors');
  });

  it('rejects malformed secret values instead of returning them', async () => {
    double.handle(() => ({ body: { Name: 'x', SecretString: '["not","a","map"]' } }));
    await expect(store.get(ORG_A, 'aws-sm:' + 'A'.repeat(32))).rejects.toBeInstanceOf(
      SecretValueInvalidError,
    );
    await expect(store.put(ORG_A, {})).rejects.toBeInstanceOf(SecretValueInvalidError);
  });
});
