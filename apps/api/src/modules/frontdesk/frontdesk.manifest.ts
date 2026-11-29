import type { Generated, ModuleManifest } from '../../kernel/public.js';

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
  ],
};

export type IdDocumentType = 'passport' | 'national_id' | 'driving_licence' | 'other';
export type ExceptionKind = 'room_not_ready' | 'balance_due';

export interface FrontDeskTables {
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
