import type { Generated, ModuleManifest } from '../../kernel/public.js';

const versioned = {
  version: 'internal',
  created_at: 'internal',
  created_by: 'internal',
  updated_at: 'internal',
  updated_by: 'internal',
} as const;
const counter = { version: 'internal', updated_at: 'internal', updated_by: 'internal' } as const;

/** B1 Inventory & Rate Engine: table manifest (B-05). No personal data is stored in B1. */
export const INVENTORY_MANIFEST: ModuleManifest = {
  module: 'inv',
  prefix: 'inv_',
  tables: [
    {
      table: 'app.inv_room_type',
      scope: 'property',
      retention: 'operational',
      history: 'app.inv_room_type_history',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        code: 'internal',
        name: 'internal',
        max_occupancy: 'internal',
        status: 'internal',
        ...versioned,
      },
    },
    {
      table: 'app.inv_room',
      scope: 'property',
      retention: 'operational',
      history: 'app.inv_room_history',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        room_type_id: 'internal',
        number: 'internal',
        floor: 'internal',
        status: 'internal',
        ...versioned,
      },
    },
    {
      table: 'app.inv_allocation',
      scope: 'property',
      retention: 'operational',
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        room_type_id: 'internal',
        stay_date: 'internal',
        total_override: 'internal',
        held: 'internal',
        ...counter,
      },
    },
    {
      table: 'app.inv_hold',
      scope: 'property',
      retention: 'operational',
      lookupIndexes: ['inv_hold_expiry_idx'],
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        reservation_ref: 'internal',
        room_type_id: 'internal',
        arrival: 'internal',
        departure: 'internal',
        quantity: 'internal',
        status: 'internal',
        expires_at: 'internal',
        ...versioned,
      },
    },
    {
      table: 'app.inv_rate_plan',
      scope: 'property',
      retention: 'operational',
      history: 'app.inv_rate_plan_history',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        code: 'internal',
        name: 'internal',
        currency: 'internal',
        status: 'internal',
        ...versioned,
      },
    },
    {
      table: 'app.inv_rate',
      scope: 'property',
      retention: 'operational',
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        rate_plan_id: 'internal',
        room_type_id: 'internal',
        stay_date: 'internal',
        amount: 'internal',
        ...counter,
      },
    },
    {
      table: 'app.inv_restriction',
      scope: 'property',
      retention: 'operational',
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        rate_plan_id: 'internal',
        room_type_id: 'internal',
        stay_date: 'internal',
        min_stay: 'internal',
        max_stay: 'internal',
        closed_to_arrival: 'internal',
        stop_sell: 'internal',
        ...counter,
      },
    },
    {
      table: 'app.inv_idempotency_key',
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

interface Versioned {
  version: Generated<number>;
  created_at: Generated<Date>;
  created_by: string;
  updated_at: Generated<Date>;
  updated_by: string;
}
interface Counter {
  version: Generated<number>;
  updated_at: Generated<Date>;
  updated_by: string;
}
type Status = 'active' | 'inactive';
export type HoldStatus = 'held' | 'committed' | 'released' | 'expired' | 'returned';

/** Dates are property-local calendar dates, carried as 'YYYY-MM-DD' strings (never time zones). */
export interface InventoryTables {
  'app.inv_room_type': Versioned & {
    id: string;
    organization_id: string;
    property_id: string;
    code: string;
    name: string;
    max_occupancy: number;
    status: Status;
  };
  'app.inv_room': Versioned & {
    id: string;
    organization_id: string;
    property_id: string;
    room_type_id: string;
    number: string;
    floor: string | null;
    status: Status;
  };
  'app.inv_allocation': Counter & {
    organization_id: string;
    property_id: string;
    room_type_id: string;
    stay_date: string;
    total_override: number | null;
    held: Generated<number>;
  };
  'app.inv_hold': Versioned & {
    id: string;
    organization_id: string;
    property_id: string;
    reservation_ref: string;
    room_type_id: string;
    arrival: string;
    departure: string;
    quantity: number;
    status: HoldStatus;
    expires_at: Date;
  };
  'app.inv_rate_plan': Versioned & {
    id: string;
    organization_id: string;
    property_id: string;
    code: string;
    name: string;
    currency: string;
    status: Status;
  };
  'app.inv_rate': Counter & {
    organization_id: string;
    property_id: string;
    rate_plan_id: string;
    room_type_id: string;
    stay_date: string;
    amount: string;
  };
  'app.inv_restriction': Counter & {
    organization_id: string;
    property_id: string;
    rate_plan_id: string;
    room_type_id: string;
    stay_date: string;
    min_stay: number | null;
    max_stay: number | null;
    closed_to_arrival: Generated<boolean>;
    stop_sell: Generated<boolean>;
  };
}
