import type { Generated, ModuleManifest } from '../../kernel/public.js';

const versioned = {
  version: 'internal',
  created_at: 'internal',
  created_by: 'internal',
  updated_at: 'internal',
  updated_by: 'internal',
} as const;

/** B3 CRM & Guest Profile: table manifest (B-05). Guest contact and identity columns are personal. */
export const CRM_MANIFEST: ModuleManifest = {
  module: 'crm',
  prefix: 'crm_',
  auditRecords: {
    guest_read: { fields: 'internal' },
  },
  tables: [
    {
      table: 'app.crm_guest',
      scope: 'organization',
      retention: 'operational',
      history: 'app.crm_guest_history',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        given_name: 'personal',
        family_name: 'personal',
        email: 'personal',
        phone: 'personal',
        nationality: 'personal',
        date_of_birth: 'personal',
        language: 'personal',
        notes: 'personal',
        preferences: 'personal',
        status: 'internal',
        merged_into: 'internal',
        erased_at: 'internal',
        ...versioned,
      },
    },
    {
      table: 'app.crm_consent',
      scope: 'organization',
      retention: 'operational',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        guest_id: 'internal',
        purpose: 'internal',
        channel: 'internal',
        status: 'internal',
        source: 'internal',
        jurisdiction_basis: 'internal',
        recorded_at: 'internal',
        recorded_by: 'internal',
      },
    },
    {
      table: 'app.crm_guest_stay',
      scope: 'organization',
      retention: 'operational',
      columns: {
        organization_id: 'internal',
        reservation_id: 'internal',
        guest_id: 'internal',
        property_id: 'internal',
        arrival: 'internal',
        departure: 'internal',
        status: 'internal',
        version: 'internal',
        updated_at: 'internal',
        updated_by: 'internal',
      },
    },
    {
      table: 'app.crm_guest_merge',
      scope: 'organization',
      retention: 'operational',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        survivor_id: 'internal',
        merged_id: 'internal',
        reason: 'personal',
        merged_at: 'internal',
        merged_by: 'internal',
      },
    },
    {
      table: 'app.crm_idempotency_key',
      scope: 'organization',
      retention: 'transient',
      deletableBy: ['hos_worker'],
      columns: {
        organization_id: 'internal',
        actor_id: 'internal',
        operation: 'internal',
        idempotency_key: 'internal',
        request_fingerprint: 'internal',
        response_status: 'internal',
        response_headers: 'internal',
        response_body: 'personal',
        created_at: 'internal',
        completed_at: 'internal',
        expires_at: 'internal',
      },
    },
  ],
};

export type GuestStatus = 'active' | 'inactive' | 'merged' | 'erased';

export interface CrmTables {
  'app.crm_guest': {
    id: string;
    organization_id: string;
    given_name: string | null;
    family_name: string | null;
    email: string | null;
    phone: string | null;
    nationality: string | null;
    date_of_birth: string | null;
    language: string | null;
    notes: string | null;
    preferences: Generated<Record<string, string>>;
    status: GuestStatus;
    merged_into: string | null;
    erased_at: Date | null;
    version: Generated<number>;
    created_at: Generated<Date>;
    created_by: string;
    updated_at: Generated<Date>;
    updated_by: string;
  };
  'app.crm_consent': {
    id: string;
    organization_id: string;
    guest_id: string;
    purpose: 'service_messages' | 'marketing';
    channel: 'email' | 'sms' | 'whatsapp' | 'push' | 'voice';
    status: 'granted' | 'withdrawn';
    source: 'staff' | 'guest' | 'import';
    jurisdiction_basis: string | null;
    recorded_at: Generated<Date>;
    recorded_by: string;
  };
  'app.crm_guest_stay': {
    organization_id: string;
    reservation_id: string;
    guest_id: string;
    property_id: string;
    arrival: string;
    departure: string;
    status: string;
    version: Generated<number>;
    updated_at: Generated<Date>;
    updated_by: string;
  };
  'app.crm_guest_merge': {
    id: string;
    organization_id: string;
    survivor_id: string;
    merged_id: string;
    reason: string;
    merged_at: Generated<Date>;
    merged_by: string;
  };
}
