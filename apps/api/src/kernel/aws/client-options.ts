/**
 * Common AWS SDK v3 client settings (closure items E-H): bounded retries (the SDK's standard retry
 * mode: exponential backoff with jitter, retrying throttling, 5xx and network errors), connection
 * and request timeouts, and no SDK logger, so credentials, signed URLs and payloads are never
 * logged. Credentials come from the SDK default provider chain unless a test passes static ones.
 */
/** The subset of the AWS configuration every client needs (structurally the config's AwsConfig). */
export interface AwsClientSettings {
  readonly region: string | null;
  readonly endpoint: string | null;
  readonly maxAttempts: number;
  readonly connectTimeoutMs: number;
  readonly requestTimeoutMs: number;
}

export interface AwsClientOptions {
  readonly region: string;
  readonly maxAttempts: number;
  readonly retryMode: 'standard';
  readonly requestHandler: {
    readonly connectionTimeout: number;
    readonly requestTimeout: number;
    /** Without it the SDK only warns when the request timeout passes (it would wait forever). */
    readonly throwOnRequestTimeout: true;
  };
  readonly endpoint?: string;
  readonly credentials?: { readonly accessKeyId: string; readonly secretAccessKey: string };
}

export function awsClientOptions(
  config: AwsClientSettings,
  overrides: { readonly credentials?: AwsClientOptions['credentials'] } = {},
): AwsClientOptions {
  if (config.region === null) throw new Error('AWS_REGION is required for an AWS adapter');
  return {
    region: config.region,
    maxAttempts: config.maxAttempts,
    retryMode: 'standard',
    requestHandler: {
      connectionTimeout: config.connectTimeoutMs,
      requestTimeout: config.requestTimeoutMs,
      throwOnRequestTimeout: true,
    },
    ...(config.endpoint !== null ? { endpoint: config.endpoint } : {}),
    ...(overrides.credentials !== undefined ? { credentials: overrides.credentials } : {}),
  };
}

/** The AWS error name of an SDK exception (never its message, which may echo request data). */
export function awsErrorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}

const TRANSIENT = new Set([
  'ThrottlingException',
  'Throttling',
  'TooManyRequestsException',
  'RequestLimitExceeded',
  'SlowDown',
  'ServiceUnavailable',
  'ServiceUnavailableException',
  'InternalError',
  'InternalFailure',
  'InternalServiceError',
  'InternalServiceErrorException',
  'RequestTimeout',
  'TimeoutError',
  'AbortError',
]);

/** Whether an error (after the SDK's own retries) is an outage or throttling rather than a fault. */
export function isTransientAwsError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  return (
    TRANSIENT.has(error.name) ||
    (status !== undefined && status >= 500) ||
    ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'].includes(
      (error as { code?: string }).code ?? '',
    )
  );
}
