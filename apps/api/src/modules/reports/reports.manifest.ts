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

/** M9 Reports & Analytics: table manifest (B-05). Read models and saved definitions only (MM-10). */
export const REPORTS_MANIFEST: ModuleManifest = {
  module: 'rpt',
  prefix: 'rpt_',
  tables: [
    {
      table: 'app.rpt_stay',
      scope: 'property',
      retention: 'operational',
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        reservation_id: 'internal',
        guest_id: 'internal',
        arrival: 'internal',
        departure: 'internal',
        status: 'internal',
        room_id: 'internal',
        checked_out_on: 'internal',
        source_version: 'internal',
        updated_at: 'internal',
      },
    },
    {
      table: 'app.rpt_posting',
      scope: 'property',
      retention: 'financial',
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        posting_id: 'internal',
        business_date: 'internal',
        bucket: 'internal',
        amount: 'internal',
        currency: 'internal',
        recorded_at: 'internal',
      },
    },
    {
      table: 'app.rpt_payment_event',
      scope: 'property',
      retention: 'financial',
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        event_id: 'internal',
        occurred_at: 'internal',
        kind: 'internal',
        method: 'internal',
        amount: 'internal',
        currency: 'internal',
        business_date: 'internal',
      },
    },
    {
      table: 'app.rpt_hk_event',
      scope: 'property',
      retention: 'operational',
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        event_id: 'internal',
        occurred_at: 'internal',
        kind: 'internal',
        task_kind: 'internal',
      },
    },
    {
      table: 'app.rpt_guest_event',
      scope: 'organization',
      retention: 'operational',
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        event_id: 'internal',
        occurred_at: 'internal',
      },
    },
    {
      table: 'app.rpt_definition',
      scope: 'property',
      retention: 'operational',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        name: 'internal',
        report: 'internal',
        period_days: 'internal',
        period_end: 'internal',
        archived_at: 'internal',
        version: 'internal',
        created_at: 'internal',
        created_by: 'internal',
        updated_at: 'internal',
        updated_by: 'internal',
      },
    },
    idempotency('app.rpt_idempotency_key'),
  ],
};

export type ReportName = 'occupancy' | 'revenue' | 'payments' | 'housekeeping' | 'guests';

export interface ReportsTables {
  'app.rpt_stay': {
    organization_id: string;
    property_id: string;
    reservation_id: string;
    guest_id: string;
    arrival: string;
    departure: string;
    status: string;
    room_id: string | null;
    checked_out_on: string | null;
    source_version: number;
    updated_at: Generated<Date>;
  };
  'app.rpt_posting': {
    organization_id: string;
    property_id: string;
    posting_id: string;
    business_date: string;
    bucket: 'room' | 'charge' | 'allowance';
    amount: string;
    currency: string;
    recorded_at: Generated<Date>;
  };
  'app.rpt_payment_event': {
    organization_id: string;
    property_id: string;
    event_id: string;
    occurred_at: Date;
    kind: 'captured' | 'refunded';
    method: string;
    amount: string;
    currency: string;
    business_date: string | null;
  };
  'app.rpt_hk_event': {
    organization_id: string;
    property_id: string;
    event_id: string;
    occurred_at: Date;
    kind: 'task_completed' | 'inspection_approved' | 'inspection_rejected';
    task_kind: string | null;
  };
  'app.rpt_guest_event': {
    organization_id: string;
    property_id: string | null;
    event_id: string;
    occurred_at: Date;
  };
  'app.rpt_definition': {
    id: string;
    organization_id: string;
    property_id: string;
    name: string;
    report: ReportName;
    period_days: number;
    period_end: 'today' | 'yesterday';
    archived_at: Date | null;
    version: Generated<number>;
    created_at: Generated<Date>;
    created_by: string;
    updated_at: Generated<Date>;
    updated_by: string;
  };
}
