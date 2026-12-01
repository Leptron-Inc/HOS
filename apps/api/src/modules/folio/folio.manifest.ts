import type { Generated, ModuleManifest } from '../../kernel/public.js';

/** F1 Folio Management: table manifest (B-05). Postings are append-only (C-04). */
export const FOLIO_MANIFEST: ModuleManifest = {
  module: 'fol',
  prefix: 'fol_',
  auditRecords: {
    // A room night posted after its business date had closed (never silent).
    late_room_charge: {
      posting_id: 'internal',
      night: 'internal',
      posted_on_business_date: 'internal',
    },
    // A charge or allowance posted to an earlier, closed business date (night audit, TQ-04).
    backdated_posting: {
      posting_id: 'internal',
      kind: 'internal',
      amount: 'internal',
      currency: 'internal',
      posted_to_business_date: 'internal',
      entered_on_business_date: 'internal',
      reason: 'internal',
    },
  },
  tables: [
    {
      table: 'app.fol_folio',
      scope: 'property',
      retention: 'operational',
      history: 'app.fol_folio_history',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        reservation_id: 'internal',
        guest_id: 'internal',
        currency: 'internal',
        status: 'internal',
        closed_at: 'internal',
        version: 'internal',
        created_at: 'internal',
        created_by: 'internal',
        updated_at: 'internal',
        updated_by: 'internal',
      },
    },
    {
      table: 'app.fol_posting',
      scope: 'property',
      retention: 'operational',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        folio_id: 'internal',
        kind: 'internal',
        description: 'internal',
        amount: 'internal',
        currency: 'internal',
        business_date: 'internal',
        source: 'internal',
        source_ref: 'internal',
        corrects_posting_id: 'internal',
        transfer_group_id: 'internal',
        reason: 'internal',
        tax_status: 'internal',
        created_at: 'internal',
        created_by: 'internal',
      },
    },
    {
      table: 'app.fol_idempotency_key',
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

export type PostingKind =
  | 'room_charge'
  | 'charge'
  | 'allowance'
  | 'reversal'
  | 'transfer_out'
  | 'transfer_in'
  | 'payment'
  | 'refund';

export interface FolioTables {
  'app.fol_folio': {
    id: string;
    organization_id: string;
    property_id: string;
    reservation_id: string;
    guest_id: string;
    currency: string;
    status: 'open' | 'closed';
    closed_at: Date | null;
    version: Generated<number>;
    created_at: Generated<Date>;
    created_by: string;
    updated_at: Generated<Date>;
    updated_by: string;
  };
  'app.fol_posting': {
    id: string;
    organization_id: string;
    property_id: string;
    folio_id: string;
    kind: PostingKind;
    description: string;
    amount: string;
    currency: string;
    business_date: string;
    source: 'automatic' | 'manual';
    source_ref: string | null;
    corrects_posting_id: string | null;
    transfer_group_id: string | null;
    reason: string | null;
    tax_status: Generated<'not_calculated'>;
    created_at: Generated<Date>;
    created_by: string;
  };
}
