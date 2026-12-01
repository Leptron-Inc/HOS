/**
 * Privileged-operation MFA policy (P2; module map P2 "Authentication (SSO/MFA)"; technical
 * architecture §6; closure item A). Defined centrally: a permission is privileged when it can change
 * who may do what, expose audit or security data, activate external connections or process
 * data-protection requests. Any role containing one is a privileged role.
 *
 * Assurance comes ONLY from verified token claims (amr / acr / auth_time) of an issuer whose MFA
 * values are configured (HOS_IDENTITY_ISSUERS[].mfa). Client headers and unverified claims never count.
 * Machine identities (service identities, platform identities) authenticate with client credentials
 * and are outside this policy; their access is limited by their own grants.
 */
export const PRIVILEGED_PERMISSIONS: ReadonlySet<string> = new Set([
  'iam:user:manage',
  'iam:role:manage',
  'integration:connector:configure',
  'integration:connector:activate',
  'compliance:data_request:process',
  'compliance:data_request:approve',
  'audit:read',
  'config:organization:change',
  'workflow:definition:manage',
  'workflow:dead_letter:replay',
  // Irreversible or financial actions added with B3 and F1 (internal review 2026-11-29).
  'crm:guest:merge',
  'folio:posting:adjust',
  'folio:transfer',
  // A posting to a closed business date changes the books of a finished day.
  'folio:posting:backdate',
  'payment:refund',
  // The business-day close (TQ-04) cannot be undone.
  'frontdesk:night_audit:run',
]);

export function isPrivilegedPermission(permission: string): boolean {
  return PRIVILEGED_PERMISSIONS.has(permission);
}

export function isPrivilegedRole(permissions: readonly string[]): boolean {
  return permissions.some(isPrivilegedPermission);
}

/** Verified authentication assurance of the current principal. */
export type AuthAssurance =
  | { readonly kind: 'interactive'; readonly mfa: boolean; readonly authTime: Date | null }
  /** Background work on behalf of a person: whether that person had MFA when the work was initiated. */
  | { readonly kind: 'delegated'; readonly mfa: boolean }
  | { readonly kind: 'machine' };

export type MfaFailure = 'mfa_missing' | 'mfa_stale';

/** Clock skew tolerated for an authentication time in the future; beyond it, the time is not trusted. */
const AUTH_TIME_FUTURE_TOLERANCE_MS = 60_000;

/** Returns null when the assurance satisfies the policy for a privileged permission. */
export function mfaFailure(
  assurance: AuthAssurance | null,
  maxAgeSeconds: number,
  now: Date = new Date(),
): MfaFailure | null {
  if (assurance === null) return 'mfa_missing';
  switch (assurance.kind) {
    case 'machine':
      return null;
    case 'delegated':
      return assurance.mfa ? null : 'mfa_missing';
    case 'interactive':
      if (!assurance.mfa) return 'mfa_missing';
      if (
        assurance.authTime === null ||
        now.getTime() - assurance.authTime.getTime() > maxAgeSeconds * 1000 ||
        assurance.authTime.getTime() - now.getTime() > AUTH_TIME_FUTURE_TOLERANCE_MS
      )
        return 'mfa_stale';
      return null;
  }
}
