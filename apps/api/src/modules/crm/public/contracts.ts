import { defineEvent, z } from '../../../kernel/public.js';
import { defineSetting } from '../../configuration/public/index.js';
import { definePermissions } from '../../iam/public/permissions.js';

/** B3 public interface (F-15): permissions, events, settings and views. */
export const CRM_PERMISSIONS = definePermissions([
  {
    code: 'crm:guest:read',
    description: 'Read guest profiles (personal data)',
    scopes: ['organization', 'property'],
  },
  {
    code: 'crm:guest:write',
    description: 'Create and change guest profiles and preferences',
    scopes: ['organization', 'property'],
  },
  {
    code: 'crm:consent:write',
    description: 'Record consent given or withdrawn by a guest',
    scopes: ['organization', 'property'],
  },
  {
    code: 'crm:guest:merge',
    description: 'Merge duplicate guest profiles (module map B3)',
    scopes: ['organization'],
  },
]);

/**
 * Whether reads of a guest profile are audited. The module map says "where a jurisdiction requires
 * it" (U-013); until jurisdiction rules exist the conservative default is to audit every read.
 */
export const AUDIT_GUEST_READS = defineSetting({
  key: 'crm.audit_guest_reads',
  description: 'Record an audit entry for every read of a guest profile (default true)',
  schema: z.boolean(),
  defaultValue: true,
  levels: ['template', 'organization'],
});

const guestId = z.string().uuid();
export const GuestCreated = defineEvent({
  type: 'crm.guest.created',
  version: 1,
  schema: z.strictObject({ guest_id: guestId }),
});
export const GuestUpdated = defineEvent({
  type: 'crm.guest.updated',
  version: 1,
  schema: z.strictObject({ guest_id: guestId, version: z.number().int(), status: z.string() }),
});
export const GuestMerged = defineEvent({
  type: 'crm.guest.merged',
  version: 1,
  schema: z.strictObject({ survivor_id: guestId, merged_id: guestId }),
});
export const GuestErased = defineEvent({
  type: 'crm.guest.erased',
  version: 1,
  schema: z.strictObject({ guest_id: guestId }),
});
export const ConsentChanged = defineEvent({
  type: 'crm.consent.changed',
  version: 1,
  schema: z.strictObject({
    guest_id: guestId,
    purpose: z.string(),
    channel: z.string(),
    status: z.enum(['granted', 'withdrawn']),
  }),
});

export const CONSENT_PURPOSES = ['service_messages', 'marketing'] as const;
export const CONSENT_CHANNELS = ['email', 'sms', 'whatsapp', 'push', 'voice'] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];
export type ConsentChannel = (typeof CONSENT_CHANNELS)[number];

export interface GuestView {
  readonly id: string;
  readonly given_name: string | null;
  readonly family_name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly nationality: string | null;
  readonly date_of_birth: string | null;
  readonly language: string | null;
  readonly notes: string | null;
  readonly preferences: Readonly<Record<string, string>>;
  readonly status: 'active' | 'inactive' | 'merged' | 'erased';
  readonly merged_into: string | null;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}
export interface GuestSummary {
  readonly id: string;
  readonly display_name: string;
  readonly status: GuestView['status'];
}
export interface ConsentRecordView {
  readonly id: string;
  readonly purpose: ConsentPurpose;
  readonly channel: ConsentChannel;
  readonly status: 'granted' | 'withdrawn';
  readonly source: 'staff' | 'guest' | 'import';
  readonly jurisdiction_basis: string | null;
  readonly recorded_at: string;
}
export interface DuplicateCandidate {
  readonly guest: GuestSummary;
  readonly reasons: readonly ('email' | 'phone' | 'name_and_date_of_birth')[];
}
export interface GuestStayView {
  readonly reservation_id: string;
  readonly property_id: string;
  readonly arrival: string;
  readonly departure: string;
  readonly status: string;
}
