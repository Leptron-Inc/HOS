import type { Generated, ModuleManifest } from '../../kernel/public.js';

const versioned = {
  version: 'internal',
  created_at: 'internal',
  created_by: 'internal',
  updated_at: 'internal',
  updated_by: 'internal',
} as const;

/** O2 Housekeeping Management: table manifest (B-05). */
export const HOUSEKEEPING_MANIFEST: ModuleManifest = {
  module: 'hk',
  prefix: 'hk_',
  tables: [
    {
      table: 'app.hk_room_status',
      scope: 'property',
      retention: 'operational',
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        room_id: 'internal',
        status: 'internal',
        version: 'internal',
        updated_at: 'internal',
        updated_by: 'internal',
      },
    },
    {
      table: 'app.hk_task',
      scope: 'property',
      retention: 'operational',
      history: 'app.hk_task_history',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        room_id: 'internal',
        kind: 'internal',
        business_date: 'internal',
        reservation_id: 'internal',
        status: 'internal',
        assigned_to: 'internal',
        notes: 'internal',
        started_at: 'internal',
        completed_at: 'internal',
        inspected_at: 'internal',
        inspected_by: 'internal',
        ...versioned,
      },
    },
    {
      table: 'app.hk_lost_item',
      scope: 'property',
      retention: 'operational',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        room_id: 'internal',
        location: 'internal',
        description: 'personal',
        status: 'internal',
        outcome_note: 'personal',
        found_at: 'internal',
        ...versioned,
      },
    },
    {
      table: 'app.hk_idempotency_key',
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

interface Versioned {
  version: Generated<number>;
  created_at: Generated<Date>;
  created_by: string;
  updated_at: Generated<Date>;
  updated_by: string;
}
export type RoomStatus = 'dirty' | 'clean' | 'inspected';
export type TaskKind = 'checkout' | 'stayover' | 'deep_clean';
export type TaskStatus = 'open' | 'in_progress' | 'completed' | 'inspected' | 'cancelled';

export interface HousekeepingTables {
  'app.hk_room_status': {
    organization_id: string;
    property_id: string;
    room_id: string;
    status: RoomStatus;
    version: Generated<number>;
    updated_at: Generated<Date>;
    updated_by: string;
  };
  'app.hk_task': Versioned & {
    id: string;
    organization_id: string;
    property_id: string;
    room_id: string;
    kind: TaskKind;
    business_date: string;
    reservation_id: string | null;
    status: TaskStatus;
    assigned_to: string | null;
    notes: string | null;
    started_at: Date | null;
    completed_at: Date | null;
    inspected_at: Date | null;
    inspected_by: string | null;
  };
  'app.hk_lost_item': Versioned & {
    id: string;
    organization_id: string;
    property_id: string;
    room_id: string | null;
    location: string | null;
    description: string;
    status: 'stored' | 'returned' | 'disposed';
    outcome_note: string | null;
    found_at: Generated<Date>;
  };
}
