import { AsyncLocalStorage } from 'node:async_hooks';
import { currentContext } from '../../../kernel/public.js';
import type { AuthorizationTarget, PrincipalGrants } from './grants.js';
import {
  isPrivilegedPermission,
  mfaFailure,
  type AuthAssurance,
  type MfaFailure,
} from './mfa-policy.js';

/**
 * Request-scoped authorization (CX-07, F-16). The trusted entry point evaluates the principal's
 * grants once and runs the unit of work with them; every module authorizes its own actions with
 * `requirePermission`, and never assumes a caller already checked.
 */
export class PermissionDeniedError extends Error {
  constructor(
    readonly permission: string,
    readonly target: AuthorizationTarget,
  ) {
    super(`permission ${permission} denied`);
    this.name = 'PermissionDeniedError';
  }
}

const storage = new AsyncLocalStorage<PrincipalGrants>();

export function runWithGrants<T>(grants: PrincipalGrants, work: () => Promise<T>): Promise<T> {
  return storage.run(grants, work);
}

function grantsForCurrentContext(): PrincipalGrants {
  const grants = storage.getStore();
  const ctx = currentContext();
  if (
    grants === undefined ||
    grants.actorId !== ctx.actor.id ||
    grants.organizationId !== ctx.tenant.organizationId
  ) {
    throw new PermissionDeniedError('(no evaluated grants)', {});
  }
  return grants;
}

export function hasPermission(permission: string, target: AuthorizationTarget = {}): boolean {
  return grantsForCurrentContext().allows(permission, target);
}

/** Raised when the principal holds a privileged permission but not the MFA assurance it needs. */
export class MfaRequiredError extends PermissionDeniedError {
  constructor(
    permission: string,
    target: AuthorizationTarget,
    readonly reason: MfaFailure,
  ) {
    super(permission, target);
    this.name = 'MfaRequiredError';
  }
}

let mfaMaxAgeSeconds = 43_200;
/** Set once at start-up from configuration (IAM_MFA_MAX_AGE_SECONDS). */
export function configureMfaPolicy(options: { readonly maxAgeSeconds: number }): void {
  mfaMaxAgeSeconds = options.maxAgeSeconds;
}

/**
 * The central MFA policy decision for one permission: null when the assurance suffices (or the
 * permission is not privileged), otherwise the reason for denial.
 */
export function privilegedAssuranceFailure(
  permission: string,
  assurance: AuthAssurance | null,
): MfaFailure | null {
  return isPrivilegedPermission(permission) ? mfaFailure(assurance, mfaMaxAgeSeconds) : null;
}

/** Throws PermissionDeniedError (or MfaRequiredError); the entry point records the denial. */
export function requirePermission(permission: string, target: AuthorizationTarget = {}): void {
  if (!hasPermission(permission, target)) throw new PermissionDeniedError(permission, target);
  const failure = privilegedAssuranceFailure(permission, grantsForCurrentContext().assurance);
  if (failure !== null) throw new MfaRequiredError(permission, target, failure);
}

/** Whether the current principal could pass a privileged check now (recorded for delegated work). */
export function currentAssuranceHasMfa(): boolean {
  const assurance = grantsForCurrentContext().assurance;
  return (
    assurance !== null &&
    assurance.kind !== 'machine' &&
    mfaFailure(assurance, mfaMaxAgeSeconds) === null
  );
}
