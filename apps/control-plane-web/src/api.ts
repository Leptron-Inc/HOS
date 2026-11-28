/** Control Plane API client (through the /cp proxy) and development sign-in. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${status} ${code}`);
    this.name = 'ApiError';
  }
}

const TOKEN_KEY = 'hos.cp.token';
export const session = {
  get: () => sessionStorage.getItem(TOKEN_KEY),
  set: (token: string | null) =>
    token === null
      ? sessionStorage.removeItem(TOKEN_KEY)
      : sessionStorage.setItem(TOKEN_KEY, token),
};

export async function cp<T>(
  token: string,
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' = 'GET',
  body?: unknown,
): Promise<T> {
  const response = await fetch(`/cp${path}`, {
    method,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  const parsed: unknown = text === '' ? {} : JSON.parse(text);
  if (!response.ok) {
    const code =
      typeof parsed === 'object' && parsed !== null && 'code' in parsed
        ? String(parsed.code)
        : 'error';
    throw new ApiError(response.status, code);
  }
  return parsed as T;
}

/** Development only: the local identity issuer signs an operator token (no provider yet, D-021). */
export async function devSignIn(subject: string): Promise<string> {
  const response = await fetch('/idp/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ issuer: 'operators', subject }),
  });
  const body = (await response.json()) as { access_token?: unknown };
  if (!response.ok || typeof body.access_token !== 'string') throw new Error('sign-in failed');
  return body.access_token;
}

export const errorText = (error: unknown): string =>
  error instanceof ApiError
    ? `${error.code} (${error.status})`
    : 'The Control Plane could not be reached.';

export interface Me {
  readonly subject: string;
  readonly display_name: string;
  readonly permissions: readonly string[];
}
export interface Organization {
  readonly id: string;
  readonly display_name: string;
  readonly cell_id: string;
  readonly first_administrator_name: string;
  readonly provisioning_status: string;
  readonly invitation_issued_at: string | null;
  readonly last_error: string | null;
  readonly property_count?: number;
  readonly created_at: string;
}
export interface Property {
  readonly id: string;
  readonly organization_id: string;
  readonly display_name: string;
  readonly country_code: string;
  readonly requested_status: 'active' | 'inactive';
  readonly lifecycle_status: string;
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly config_version: number;
  readonly applied_config_version: number;
  readonly configuration_in_sync: boolean;
  readonly last_error: string | null;
}
export interface ProvisioningRequest {
  readonly id: string;
  readonly property_id?: string | null;
  readonly step: string;
  readonly outcome: string;
  readonly http_status: number | null;
  readonly error_code: string | null;
  readonly correlation_id: string;
  readonly requested_by: string;
  readonly completed_at: string;
}
export interface Invitation {
  readonly token: string;
  readonly expires_at: string;
}
export interface OperatorGrant {
  readonly subject: string;
  readonly display_name: string;
  readonly permissions: readonly string[];
  readonly status: string;
  readonly updated_by: string;
}
export interface AuditRecord {
  readonly sequence: string;
  readonly recorded_at: string;
  readonly actor_subject: string;
  readonly action: string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly correlation_id: string;
}
