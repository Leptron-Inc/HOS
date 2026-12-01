import type { Generated, ModuleManifest } from '../../kernel/public.js';

/** P7 Security & Compliance services: table manifest (B-05). */
export const SECURITY_MANIFEST: ModuleManifest = {
  module: 'sec',
  prefix: 'sec_',
  tables: [
    {
      table: 'app.sec_data_request',
      scope: 'organization',
      retention: 'audit',
      lookupIndexes: ['sec_data_request_export_due_idx', 'sec_data_request_export_expiry_idx'],
      columns: {
        id: 'internal',
        organization_id: 'internal',
        request_type: 'internal',
        subject_type: 'internal',
        subject_id: 'internal',
        status: 'internal',
        required_modules: 'internal',
        completed_modules: 'internal',
        received_at: 'internal',
        completed_at: 'internal',
        // Closure item B: review, fulfilment lease and export metadata (never the content).
        reviewed_by: 'internal',
        reviewed_at: 'internal',
        attempts: 'internal',
        lease_until: 'internal',
        failure_code: 'internal',
        export_storage_key: 'internal',
        export_size_bytes: 'internal',
        export_sha256: 'internal',
        export_expires_at: 'internal',
        export_purged_at: 'internal',
        version: 'internal',
        created_at: 'internal',
        created_by: 'internal',
        updated_at: 'internal',
        updated_by: 'internal',
      },
    },
    {
      table: 'app.sec_idempotency_key',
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
        response_body: 'internal',
        created_at: 'internal',
        completed_at: 'internal',
        expires_at: 'internal',
      },
    },
  ],
};

export interface SecurityTables {
  'app.sec_data_request': {
    id: string;
    organization_id: string;
    request_type: 'access' | 'erasure';
    subject_type: 'user' | 'guest';
    subject_id: string;
    status: 'received' | 'approved' | 'processing' | 'completed' | 'rejected' | 'failed';
    required_modules: string[];
    completed_modules: Generated<string[]>;
    received_at: Generated<Date>;
    completed_at: Date | null;
    reviewed_by: string | null;
    reviewed_at: Date | null;
    attempts: Generated<number>;
    lease_until: Date | null;
    failure_code: string | null;
    export_storage_key: string | null;
    export_size_bytes: string | number | null;
    export_sha256: Buffer | null;
    export_expires_at: Date | null;
    export_purged_at: Date | null;
    version: Generated<number>;
    created_at: Generated<Date>;
    created_by: string;
    updated_at: Generated<Date>;
    updated_by: string;
  };
}
