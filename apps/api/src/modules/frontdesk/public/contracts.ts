import { defineEvent, z } from '../../../kernel/public.js';

/**
 * O1 public interface (F-15). O1 adds no permissions (module map O1): every action needs the
 * permissions of the module that owns the data it changes.
 */
export const RegistrationCompleted = defineEvent({
  type: 'frontdesk.registration.completed',
  version: 1,
  schema: z.strictObject({
    reservation_id: z.string().uuid(),
    id_document_type: z.string(),
    id_verified: z.boolean(),
  }),
});
export const RoomMoved = defineEvent({
  type: 'frontdesk.room.moved',
  version: 1,
  schema: z.strictObject({
    reservation_id: z.string().uuid(),
    from_room_id: z.string().uuid().nullable(),
    to_room_id: z.string().uuid(),
  }),
});
export const ExceptionRecorded = defineEvent({
  type: 'frontdesk.exception.recorded',
  version: 1,
  schema: z.strictObject({
    reservation_id: z.string().uuid(),
    kind: z.enum(['room_not_ready', 'balance_due']),
  }),
});

export interface StayRow {
  readonly reservation_id: string;
  readonly confirmation_code: string;
  readonly status: string;
  readonly source: string;
  readonly arrival: string;
  readonly departure: string;
  readonly nights: number;
  readonly adults: number;
  readonly children: number;
  readonly version: number;
  /** Null when the caller may not read guest profiles. */
  readonly guest: { readonly id: string; readonly display_name: string } | null;
  readonly room_type: { readonly id: string; readonly name: string } | null;
  readonly room: {
    readonly id: string;
    readonly number: string;
    /** Null when housekeeping status cannot be read. */
    readonly housekeeping_status: 'dirty' | 'clean' | 'inspected' | null;
  } | null;
  readonly registration_complete: boolean;
  /** Folio balance for guests in house or departed; null when not applicable or not readable. */
  readonly balance: { readonly currency: string; readonly amount: string } | null;
  readonly flags: {
    /** Confirmed and no room assigned yet. */
    readonly needs_room: boolean;
    /** Confirmed, room assigned, but housekeeping reports it dirty. */
    readonly room_not_ready: boolean;
    /** In house and the folio balance is not zero. */
    readonly balance_due: boolean;
    /** No verified registration recorded (not blocking: Q-09 default). */
    readonly registration_pending: boolean;
  };
}

export interface RegistrationView {
  readonly id_document_type: 'passport' | 'national_id' | 'driving_licence' | 'other';
  readonly id_verified: boolean;
  readonly completed_at: string;
  readonly version: number;
}
export interface RoomMoveView {
  readonly id: string;
  readonly from_room_id: string | null;
  readonly to_room_id: string;
  readonly reason: string;
  readonly moved_at: string;
}
export interface ExceptionView {
  readonly id: string;
  readonly reservation_id: string;
  readonly kind: 'room_not_ready' | 'balance_due';
  readonly room_id: string | null;
  readonly amount: string | null;
  readonly currency: string | null;
  readonly reason: string;
  readonly created_at: string;
}
export interface StayCard {
  readonly stay: StayRow;
  readonly registration: RegistrationView | null;
  readonly room_moves: readonly RoomMoveView[];
  readonly exceptions: readonly ExceptionView[];
}
