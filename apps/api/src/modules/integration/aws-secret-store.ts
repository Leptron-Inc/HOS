import { randomBytes, randomUUID } from 'node:crypto';
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import {
  awsErrorName,
  DependencyUnavailableError,
  isTransientAwsError,
} from '../../kernel/public.js';
import type { SecretStore } from './secret-store.js';

/**
 * P4 connector credentials in AWS Secrets Manager (closure item G; technical architecture §10).
 * Creates no AWS resources other than the connector secrets themselves, under the configured name
 * prefix, at the moment a connector is configured; the KMS key and IAM policy are provisioned
 * separately (D-025).
 *
 * - References are opaque random IDs. The secret NAME is rebuilt from the verified organization
 *   (`<prefix><organization>/<reference>`), so a reference can never address another tenant's secret.
 * - Rotation-compatible: a reference names the secret, not a version. Reads always take the
 *   AWSCURRENT stage; `replace` (and any Secrets Manager rotation) creates a new current version
 *   without changing the reference stored in tenant tables.
 * - Plaintext is never persisted or cached by HOS: it is read per use and only returned to the
 *   caller. Values, names and AWS messages are never logged or put in errors.
 * - Failures: missing secret -> SecretNotFoundError; permission -> SecretAccessDeniedError
 *   (both operational faults, alerting); throttling, timeouts and outages (after the SDK's bounded
 *   retries) -> DependencyUnavailableError (HTTP 503 with Retry-After).
 */
export interface AwsSecretStoreOptions {
  /** Ends in '/'. */
  readonly namePrefix: string;
  /** Customer-managed KMS key; null uses the account's default Secrets Manager key. */
  readonly kmsKeyId: string | null;
  readonly recoveryWindowDays: number;
}

const REF = /^aws-sm:([A-Za-z0-9_-]{32})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class SecretNotFoundError extends Error {
  constructor() {
    super('secret not found');
    this.name = 'SecretNotFoundError';
  }
}
export class SecretAccessDeniedError extends Error {
  constructor() {
    super('secret access denied');
    this.name = 'SecretAccessDeniedError';
  }
}
export class SecretValueInvalidError extends Error {
  constructor() {
    super('secret value is not a string map');
    this.name = 'SecretValueInvalidError';
  }
}

export class AwsSecretStore implements SecretStore {
  constructor(
    private readonly client: SecretsManagerClient,
    private readonly options: AwsSecretStoreOptions,
  ) {}

  async put(organizationId: string, value: Readonly<Record<string, string>>): Promise<string> {
    const reference = `aws-sm:${randomBytes(24).toString('base64url')}`;
    await this.call(() =>
      this.client.send(
        new CreateSecretCommand({
          Name: this.name(organizationId, reference),
          SecretString: serialize(value),
          ClientRequestToken: randomUUID(),
          ...(this.options.kmsKeyId !== null ? { KmsKeyId: this.options.kmsKeyId } : {}),
          Description: 'HOS connector credentials',
        }),
      ),
    );
    return reference;
  }

  async get(organizationId: string, reference: string): Promise<Readonly<Record<string, string>>> {
    const result = await this.call(() =>
      this.client.send(
        new GetSecretValueCommand({
          SecretId: this.name(organizationId, reference),
          VersionStage: 'AWSCURRENT',
        }),
      ),
    );
    return deserialize(result.SecretString);
  }

  async replace(
    organizationId: string,
    reference: string,
    value: Readonly<Record<string, string>>,
  ): Promise<void> {
    await this.call(() =>
      this.client.send(
        new PutSecretValueCommand({
          SecretId: this.name(organizationId, reference),
          SecretString: serialize(value),
          ClientRequestToken: randomUUID(),
          VersionStages: ['AWSCURRENT'],
        }),
      ),
    );
  }

  /** Schedules deletion with a recovery window; a secret that no longer exists is already deleted. */
  async delete(organizationId: string, reference: string): Promise<void> {
    try {
      await this.call(() =>
        this.client.send(
          new DeleteSecretCommand({
            SecretId: this.name(organizationId, reference),
            RecoveryWindowInDays: this.options.recoveryWindowDays,
          }),
        ),
      );
    } catch (error) {
      if (error instanceof SecretNotFoundError) return;
      throw error;
    }
  }

  private name(organizationId: string, reference: string): string {
    const match = REF.exec(reference);
    if (match === null || !UUID.test(organizationId)) throw new SecretNotFoundError();
    return `${this.options.namePrefix}${organizationId}/${match[1] ?? ''}`;
  }

  private async call<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (
        error instanceof SecretNotFoundError ||
        error instanceof SecretAccessDeniedError ||
        error instanceof SecretValueInvalidError
      ) {
        throw error; // raised by this adapter before any AWS call
      }
      const name = awsErrorName(error);
      if (name === 'ResourceNotFoundException') throw new SecretNotFoundError();
      if (name === 'AccessDeniedException' || name === 'AccessDenied')
        throw new SecretAccessDeniedError();
      if (name === 'DecryptionFailure' || name === 'KMSAccessDeniedException')
        throw new SecretAccessDeniedError();
      if (isTransientAwsError(error)) throw new DependencyUnavailableError('secret_store');
      // Anything else: a fixed message only (never AWS text, which may echo request data).
      throw new Error(`secret store request failed: ${name}`);
    }
  }
}

function serialize(value: Readonly<Record<string, string>>): string {
  const entries = Object.entries(value);
  if (
    entries.length === 0 ||
    entries.some(([k, v]) => typeof k !== 'string' || typeof v !== 'string')
  ) {
    throw new SecretValueInvalidError();
  }
  return JSON.stringify(Object.fromEntries(entries));
}

function deserialize(raw: string | undefined): Readonly<Record<string, string>> {
  if (raw === undefined) throw new SecretValueInvalidError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SecretValueInvalidError();
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((v) => typeof v !== 'string')
  ) {
    throw new SecretValueInvalidError();
  }
  return Object.freeze({ ...(parsed as Record<string, string>) });
}
