import { defineEvent, z } from '../../../kernel/public.js';
import { definePermissions } from '../../iam/public/permissions.js';

/**
 * O1 public interface (F-15). The front desk's own actions need the permissions of the module that
 * owns the data they change. The business day (night audit, TQ-04) is O1's own record, so it has its
 * own permissions: running the close is privileged (fresh MFA, like other irreversible actions).
 */
export const FRONTDESK_PERMISSIONS = definePermissions([
  {
    code: 'frontdesk:night_audit:read',
    description: 'See the business date, the day-close checklist and past day closes',
    scopes: ['organization', 'property'],
  },
  {
    code: 'frontdesk:night_audit:override',
    description:
      'Close the business day despite an overridable blocking exception, with a recorded reason',
    scopes: ['organization', 'property'],
  },
  {
    code: 'frontdesk:night_audit:run',
    description: 'Close the business day (night audit) and open the next',
    scopes: ['organization', 'property'],
  },
]);

export const BusinessDayClosed = defineEvent({
  type: 'frontdesk.business_day.closed',
  version: 1,
  schema: z.strictObject({
    business_date: z.string(),
    next_business_date: z.string(),
  }),
});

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

export interface BusinessDayView {
  readonly business_date: string;
  readonly status: 'open' | 'closed';
  readonly opened_at: string;
  readonly closed_at: string | null;
  readonly time_zone: string;
  /** The day's figures as at the close (the snapshot's), null while the day is open. */
  readonly summary: Record<string, unknown> | null;
}

export type ExceptionSeverity = 'blocker' | 'warning' | 'info';

export interface ExceptionRecord {
  readonly type: 'reservation' | 'folio' | 'payment' | 'refund';
  readonly id: string;
  readonly label: string;
}

/** One finding of the pre-audit validation. Nothing is dropped silently: every finding is listed. */
export interface AuditException {
  readonly code: string;
  readonly severity: ExceptionSeverity;
  readonly title: string;
  readonly detail: string;
  readonly count: number;
  readonly records: readonly ExceptionRecord[];
  readonly resolution: string;
  /**
   * How it gets resolved: `audit` (the audit does it), `no_show_option` (choose to mark no-shows),
   * `override` (an authorized person closes anyway, with a reason), `staff` (fix it, then check again),
   * `none` (information only).
   */
  readonly resolved_by: 'audit' | 'no_show_option' | 'override' | 'staff' | 'none';
  /** A blocker that a holder of `frontdesk:night_audit:override` may close over, with a reason. */
  readonly overridable: boolean;
}

export interface CurrencyFigures {
  readonly currency: string;
  readonly room_revenue: string;
  readonly other_charges: string;
  readonly allowances: string;
  /** Reversals and transfers, net. */
  readonly adjustments: string;
  readonly net_revenue: string;
  readonly payments_posted: string;
  readonly refunds_posted: string;
}

export interface Discrepancy {
  readonly code: string;
  readonly currency: string;
  /** What M5 (the payment record) says. */
  readonly expected: string;
  /** What the folios show. */
  readonly actual: string;
  readonly detail: string;
}

/** Reconciliation of one business date: the folio postings of that date against M5's records. */
export interface Reconciliation {
  readonly business_date: string;
  /** `live` while the day is open (can still change), `snapshot` once closed (final). */
  readonly basis: 'live' | 'snapshot';
  readonly currencies: readonly CurrencyFigures[];
  readonly postings: readonly { currency: string; kind: string; amount: string }[];
  readonly payments_received: readonly { currency: string; captured: string; refunded: string }[];
  readonly outstanding_balances: readonly {
    currency: string;
    amount: string;
    folios: number;
  }[];
  readonly discrepancies: readonly Discrepancy[];
  /** Tax is F6 (not built) and outlet/POS revenue has no integration yet: stated, never invented. */
  readonly taxes: { readonly status: 'not_available'; readonly note: string };
  readonly outlet_revenue: { readonly status: 'not_integrated'; readonly note: string };
}

export interface RunView {
  readonly id: string;
  readonly business_date: string;
  readonly attempt: number;
  readonly status: 'running' | 'completed' | 'failed';
  readonly started_at: string;
  readonly started_by: string;
  readonly finished_at: string | null;
  readonly mark_no_shows: boolean;
  readonly exceptions: readonly { code: string; severity: string; count: number }[];
  readonly overrides: readonly { code: string; reason: string; by: string }[];
  readonly steps: Record<string, unknown>;
  readonly error_code: string | null;
  readonly error_detail: string | null;
  readonly next_business_date: string | null;
}

export interface NightAuditStatus {
  /** The date the property is trading on. */
  readonly business_date: string;
  /** Today's calendar date in the property's time zone. */
  readonly calendar_date: string;
  readonly time_zone: string;
  /** `calendar`: no business day has been closed yet, so the calendar date is used. */
  readonly mode: 'calendar' | 'business_day';
  readonly days_behind_calendar: number;
  readonly open_since: string | null;
  readonly next_business_date: string;
  readonly can_close: boolean;
  /** `ready`, `needs_resolution` (blockers), `running`, `last_attempt_failed` or `not_yet_due`. */
  readonly audit_state:
    'ready' | 'needs_resolution' | 'running' | 'last_attempt_failed' | 'not_yet_due';
  /** Codes of blockers that are neither resolved by the options chosen nor overridden. */
  readonly blockers: readonly string[];
  readonly exceptions: readonly AuditException[];
  /** Confirmed reservations that should have arrived by this business date and have not. */
  readonly arrivals_pending: readonly StayRow[];
  /** Guests still in house whose departure date has come. */
  readonly departures_overdue: readonly StayRow[];
  readonly in_house: number;
  readonly balances_open: number;
  readonly reconciliation: Reconciliation;
  readonly last_run: RunView | null;
}

export interface DayCloseResult {
  readonly run_id: string;
  readonly closed_date: string;
  readonly next_business_date: string;
  readonly no_shows_marked: number;
  readonly summary: Record<string, unknown> | null;
  readonly snapshot_checksum: string;
  /** Room charges of the new night are posted after the date advances; `deferred` is finished by the worker. */
  readonly next_night_charges?: 'posted' | 'deferred';
}

export interface SnapshotView {
  readonly business_date: string;
  readonly run_id: string;
  readonly created_at: string;
  readonly checksum: string;
  /** The stored figures still hash to the stored checksum (they were not altered). */
  readonly checksum_valid: boolean;
  /** The folio postings of that date today still equal the snapshot's (false: something was posted to a closed date). */
  readonly postings_unchanged: boolean;
  readonly figures: Record<string, unknown>;
}
