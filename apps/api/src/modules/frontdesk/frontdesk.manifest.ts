import type { Generated, ModuleManifest } from '../../kernel/public.js';

const idempotency = (table: string) =>
  ({
    table,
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
  }) as const;

/** O1 Front Desk Operations: table manifest (B-05). Only what no other module owns. */
export const FRONTDESK_MANIFEST: ModuleManifest = {
  module: 'fd',
  prefix: 'fd_',
  tables: [
    {
      table: 'app.fd_registration',
      scope: 'property',
      retention: 'operational',
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        reservation_id: 'internal',
        id_document_type: 'internal',
        id_verified: 'internal',
        completed_at: 'internal',
        completed_by: 'internal',
        version: 'internal',
        updated_at: 'internal',
        updated_by: 'internal',
      },
    },
    {
      table: 'app.fd_room_move',
      scope: 'property',
      retention: 'operational',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        reservation_id: 'internal',
        from_room_id: 'internal',
        to_room_id: 'internal',
        reason: 'internal',
        moved_at: 'internal',
        moved_by: 'internal',
      },
    },
    {
      table: 'app.fd_business_day',
      scope: 'property',
      retention: 'financial',
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        business_date: 'internal',
        status: 'internal',
        opened_at: 'internal',
        closed_at: 'internal',
        closed_by: 'internal',
        time_zone: 'internal',
        tzdb_version: 'internal',
        summary: 'internal',
        version: 'internal',
        freeze_run_id: 'internal',
        freeze_until: 'internal',
      },
    },
    {
      table: 'app.fd_night_audit_run',
      scope: 'property',
      retention: 'financial',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        business_date: 'internal',
        attempt: 'internal',
        status: 'internal',
        started_at: 'internal',
        started_by: 'internal',
        heartbeat_at: 'internal',
        finished_at: 'internal',
        mark_no_shows: 'internal',
        exceptions: 'internal',
        overrides: 'internal',
        steps: 'internal',
        error_code: 'internal',
        error_detail: 'internal',
        next_business_date: 'internal',
      },
    },
    {
      table: 'app.fd_business_day_snapshot',
      scope: 'property',
      retention: 'financial',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        business_date: 'internal',
        run_id: 'internal',
        figures: 'internal',
        checksum: 'internal',
        created_at: 'internal',
        created_by: 'internal',
      },
    },
    {
      table: 'app.fd_exception',
      scope: 'property',
      retention: 'financial',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        reservation_id: 'internal',
        kind: 'internal',
        room_id: 'internal',
        amount: 'internal',
        currency: 'internal',
        reason: 'internal',
        created_at: 'internal',
        created_by: 'internal',
      },
    },
    idempotency('app.fd_idempotency_key'),
  ],
};

export type IdDocumentType = 'passport' | 'national_id' | 'driving_licence' | 'other';
export type ExceptionKind = 'room_not_ready' | 'balance_due';

export interface FrontDeskTables {
  'app.fd_business_day': {
    organization_id: string;
    property_id: string;
    business_date: string;
    status: 'open' | 'closed';
    opened_at: Date;
    closed_at: Date | null;
    closed_by: string | null;
    time_zone: string;
    tzdb_version: string;
    summary: unknown;
    version: Generated<number>;
    freeze_run_id: string | null;
    freeze_until: Date | null;
  };
  'app.fd_night_audit_run': {
    id: string;
    organization_id: string;
    property_id: string;
    business_date: string;
    attempt: number;
    status: 'running' | 'completed' | 'failed';
    started_at: Date;
    started_by: string;
    heartbeat_at: Date;
    finished_at: Date | null;
    mark_no_shows: boolean;
    exceptions: unknown;
    overrides: unknown;
    steps: unknown;
    error_code: string | null;
    error_detail: string | null;
    next_business_date: string | null;
  };
  'app.fd_business_day_snapshot': {
    id: string;
    organization_id: string;
    property_id: string;
    business_date: string;
    run_id: string;
    figures: unknown;
    checksum: string;
    created_at: Generated<Date>;
    created_by: string;
  };
  'app.fd_registration': {
    organization_id: string;
    property_id: string;
    reservation_id: string;
    id_document_type: IdDocumentType;
    id_verified: boolean;
    completed_at: Generated<Date>;
    completed_by: string;
    version: Generated<number>;
    updated_at: Generated<Date>;
    updated_by: string;
  };
  'app.fd_room_move': {
    id: string;
    organization_id: string;
    property_id: string;
    reservation_id: string;
    from_room_id: string | null;
    to_room_id: string;
    reason: string;
    moved_at: Generated<Date>;
    moved_by: string;
  };
  'app.fd_exception': {
    id: string;
    organization_id: string;
    property_id: string;
    reservation_id: string;
    kind: ExceptionKind;
    room_id: string | null;
    amount: string | null;
    currency: string | null;
    reason: string;
    created_at: Generated<Date>;
    created_by: string;
  };
}
