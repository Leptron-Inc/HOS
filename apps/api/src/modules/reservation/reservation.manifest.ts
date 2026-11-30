import type { Generated, ModuleManifest } from '../../kernel/public.js';

/** B2 Reservations Engine: table manifest (B-05). */
export const RESERVATION_MANIFEST: ModuleManifest = {
  module: 'res',
  prefix: 'res_',
  auditRecords: {
    // A reservation created for an arrival before the property's current date (decision D-2).
    backdated_creation: {
      arrival: 'internal',
      departure: 'internal',
      reason: 'internal',
      property_date: 'internal',
    },
  },
  tables: [
    {
      table: 'app.res_reservation',
      scope: 'property',
      retention: 'operational',
      history: 'app.res_reservation_history',
      lookupIndexes: ['res_reservation_recovery_idx'],
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        confirmation_code: 'internal',
        guest_id: 'internal',
        status: 'internal',
        source: 'internal',
        arrival: 'internal',
        departure: 'internal',
        adults: 'internal',
        children: 'internal',
        room_type_id: 'internal',
        rate_plan_id: 'internal',
        currency: 'internal',
        nightly_rates: 'internal',
        total_amount: 'internal',
        assigned_room_id: 'internal',
        notes: 'personal',
        process_step: 'internal',
        hold_attempt: 'internal',
        hold_id: 'internal',
        stale_hold_id: 'internal',
        hold_cleanup: 'internal',
        failure_reason: 'internal',
        request_fingerprint: 'internal',
        checked_in_at: 'internal',
        checked_out_at: 'internal',
        version: 'internal',
        created_at: 'internal',
        created_by: 'internal',
        updated_at: 'internal',
        updated_by: 'internal',
      },
    },
    {
      table: 'app.res_room_night',
      scope: 'property',
      retention: 'operational',
      deletableBy: ['hos_api'],
      columns: {
        organization_id: 'internal',
        property_id: 'internal',
        room_id: 'internal',
        stay_date: 'internal',
        reservation_id: 'internal',
      },
    },
    {
      table: 'app.res_idempotency_key',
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

export type ReservationStatus =
  | 'pending'
  | 'confirmed'
  | 'in_house'
  | 'checked_out'
  | 'cancelled'
  | 'no_show'
  | 'failed'
  | 'requires_review';
export type ReservationSource = 'walk_in' | 'phone' | 'email' | 'direct';
export type FailureReason =
  'no_availability' | 'hold_expired' | 'room_type_inactive' | 'not_bookable';

export interface ReservationTables {
  'app.res_reservation': {
    id: string;
    organization_id: string;
    property_id: string;
    confirmation_code: string;
    guest_id: string;
    status: ReservationStatus;
    source: ReservationSource;
    arrival: string;
    departure: string;
    adults: number;
    children: Generated<number>;
    room_type_id: string;
    rate_plan_id: string;
    currency: string;
    nightly_rates: Record<string, string>;
    total_amount: string;
    assigned_room_id: string | null;
    notes: string | null;
    process_step: 'hold' | 'commit' | 'done';
    hold_attempt: Generated<number>;
    hold_id: string;
    stale_hold_id: string | null;
    hold_cleanup: 'release' | 'return' | null;
    failure_reason: FailureReason | null;
    request_fingerprint: Buffer;
    checked_in_at: Date | null;
    checked_out_at: Date | null;
    version: Generated<number>;
    created_at: Generated<Date>;
    created_by: string;
    updated_at: Generated<Date>;
    updated_by: string;
  };
  'app.res_room_night': {
    organization_id: string;
    property_id: string;
    room_id: string;
    stay_date: string;
    reservation_id: string;
  };
}
