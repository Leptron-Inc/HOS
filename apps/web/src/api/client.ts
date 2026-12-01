/**
 * Calls the HOS cell API with the signed-in user's bearer token. Writes carry an Idempotency-Key
 * (tenancy specification: every mutating request is idempotent). Errors surface the API's
 * problem code; no response data is invented on failure.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${status} ${code}`);
    this.name = 'ApiError';
  }
}

export interface ApiOptions {
  readonly token: string;
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH';
  readonly body?: unknown;
  /** The resource version for conditional updates (If-Match, E-19). */
  readonly ifMatch?: number;
  /** A fixed Idempotency-Key, so a retry of a multi-step request resumes instead of repeating. */
  readonly idempotencyKey?: string;
}

export async function apiFetch<T>(baseUrl: string, path: string, options: ApiOptions): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${options.token}`,
  };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['idempotency-key'] = options.idempotencyKey ?? crypto.randomUUID();
  if (options.ifMatch !== undefined) headers['if-match'] = `"${options.ifMatch}"`;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  const body: unknown = text === '' ? {} : JSON.parse(text);
  if (!response.ok) {
    const code =
      typeof body === 'object' && body !== null && 'code' in body ? String(body.code) : 'error';
    throw new ApiError(response.status, code);
  }
  return body as T;
}
