import { describe, expect, it } from 'vitest';
import { isPrivilegedPermission, mfaFailure } from '../../src/modules/iam/public/mfa-policy.js';

const NOW = new Date('2026-11-27T12:00:00Z');
const ago = (s: number) => new Date(NOW.getTime() - s * 1000);

describe('privileged-operation MFA policy (closure item A)', () => {
  it('classifies privileged permissions centrally', () => {
    expect(isPrivilegedPermission('iam:role:manage')).toBe(true);
    expect(isPrivilegedPermission('audit:read')).toBe(true);
    expect(isPrivilegedPermission('tenant:department:read')).toBe(false);
  });

  it('missing assurance fails closed', () => {
    expect(mfaFailure(null, 600, NOW)).toBe('mfa_missing');
  });

  it('interactive: requires verified MFA within the maximum authentication age', () => {
    expect(mfaFailure({ kind: 'interactive', mfa: true, authTime: ago(60) }, 600, NOW)).toBeNull();
    expect(mfaFailure({ kind: 'interactive', mfa: false, authTime: ago(60) }, 600, NOW)).toBe(
      'mfa_missing',
    );
    expect(mfaFailure({ kind: 'interactive', mfa: true, authTime: ago(601) }, 600, NOW)).toBe(
      'mfa_stale',
    );
    expect(mfaFailure({ kind: 'interactive', mfa: true, authTime: null }, 600, NOW)).toBe(
      'mfa_stale',
    );
    // An authentication time in the future (beyond clock skew) can't make MFA look fresh.
    expect(mfaFailure({ kind: 'interactive', mfa: true, authTime: ago(-30) }, 600, NOW)).toBeNull();
    expect(mfaFailure({ kind: 'interactive', mfa: true, authTime: ago(-3600) }, 600, NOW)).toBe(
      'mfa_stale',
    );
  });

  it('delegated background work carries the initiator state; machine identities are exempt', () => {
    expect(mfaFailure({ kind: 'delegated', mfa: true }, 600, NOW)).toBeNull();
    expect(mfaFailure({ kind: 'delegated', mfa: false }, 600, NOW)).toBe('mfa_missing');
    expect(mfaFailure({ kind: 'machine' }, 600, NOW)).toBeNull();
  });
});
