import { defineEvent, z } from '../../../kernel/public.js';
import { definePermissions } from '../../iam/public/permissions.js';

/** B2 public interface (F-15): permissions, events and views. */
export const RESERVATION_PERMISSIONS = definePermissions([
  {
    code: 'reservation:read',
    description: 'Read reservations and front-desk lists',
    scopes: ['organization', 'property'],
  },
  {
    code: 'reservation:create',
    description: 'Create reservations',
    scopes: ['organization', 'property'],
  },
  {
    code: 'reservation:create_backdated',
    description:
      "Create a reservation whose arrival is before the property's current date (needs a recorded reason)",
    scopes: ['organization', 'property'],
  },
  {
    code: 'reservation:modify',
    description: 'Change dates, room type, guest, occupancy or notes of a reservation',
    scopes: ['organization', 'property'],
  },
  {
    code: 'reservation:cancel',
    description: 'Cancel reservations',
    scopes: ['organization', 'property'],
  },
  {
    code: 'reservation:stay:manage',
    description: 'Assign rooms, check in, check out and record no-shows',
    scopes: ['organization', 'property'],
  },
]);

/** Every reservation event carries the same lifecycle snapshot (B3 builds stay history from it). */
export const ReservationSnapshot = z.strictObject({
  reservation_id: z.string().uuid(),
  guest_id: z.string().uuid(),
  property_id: z.string().uuid(),
  arrival: z.string(),
  departure: z.string(),
  status: z.string(),
  version: z.number().int(),
  /** Additive (v1-compatible): the assigned room, when one is assigned (O2 housekeeping). */
  assigned_room_id: z.string().uuid().nullable().optional(),
  /** Additive (v1-compatible): the property's business date of the event (check-out). */
  business_date: z.string().optional(),
});
const reservationEvent = (type: string) =>
  defineEvent({ type, version: 1, schema: ReservationSnapshot });
export const ReservationCreated = reservationEvent('reservation.created');
export const ReservationConfirmed = reservationEvent('reservation.confirmed');
export const ReservationFailed = reservationEvent('reservation.failed');
export const ReservationModified = reservationEvent('reservation.modified');
export const ReservationCancelled = reservationEvent('reservation.cancelled');
export const ReservationRoomAssigned = reservationEvent('reservation.room_assigned');
export const ReservationCheckedIn = reservationEvent('reservation.checked_in');
export const ReservationCheckedOut = reservationEvent('reservation.checked_out');
export const ReservationNoShow = reservationEvent('reservation.no_show');
export const RESERVATION_EVENTS = [
  ReservationCreated,
  ReservationConfirmed,
  ReservationFailed,
  ReservationModified,
  ReservationCancelled,
  ReservationRoomAssigned,
  ReservationCheckedIn,
  ReservationCheckedOut,
  ReservationNoShow,
];

export interface ReservationView {
  readonly id: string;
  readonly confirmation_code: string;
  readonly property_id: string;
  readonly guest_id: string;
  readonly status:
    | 'pending'
    | 'confirmed'
    | 'in_house'
    | 'checked_out'
    | 'cancelled'
    | 'no_show'
    | 'failed'
    | 'requires_review';
  readonly source: 'walk_in' | 'phone' | 'email' | 'direct';
  readonly arrival: string;
  readonly departure: string;
  readonly nights: number;
  readonly adults: number;
  readonly children: number;
  readonly room_type_id: string;
  readonly rate_plan_id: string;
  readonly currency: string;
  readonly nightly_rates: Readonly<Record<string, string>>;
  readonly total_amount: string;
  readonly assigned_room_id: string | null;
  readonly notes: string | null;
  readonly failure_reason: string | null;
  readonly checked_in_at: string | null;
  readonly checked_out_at: string | null;
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

/**
 * The property's business calendar (TQ-04, option B): implemented by O1's day close and given to B2 at
 * wiring time, so that B2 does not depend on O1. Every method answers null for a property that has no
 * business-day record yet; it then trades on its calendar date.
 */
export interface BusinessCalendar {
  /** The open business date. */
  currentDate(propertyId: string): Promise<string | null>;
  /** The business date that was open at an instant. */
  dateAt(propertyId: string, instant: Date): Promise<string | null>;
  /** The business days overlapping a window, for mapping many instants to dates in memory. */
  days(
    propertyId: string,
    from: Date,
    to: Date,
  ): Promise<readonly { date: string; from: Date; to: Date | null }[]>;
}

export interface CreateReservationInput {
  readonly guest_id: string;
  readonly room_type_id: string;
  readonly rate_plan_id: string;
  readonly arrival: string;
  readonly departure: string;
  readonly adults: number;
  readonly children: number;
  readonly source: 'walk_in' | 'phone' | 'email' | 'direct';
  readonly notes: string | null;
  /** Required, with `reservation:create_backdated`, when the arrival is before the property's date. */
  readonly backdated_reason?: string | null;
}
