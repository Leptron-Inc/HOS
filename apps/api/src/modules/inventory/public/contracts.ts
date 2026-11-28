import { defineEvent, z } from '../../../kernel/public.js';
import { defineSetting } from '../../configuration/public/index.js';
import { definePermissions } from '../../iam/public/permissions.js';

/** B1 public interface (F-15): permissions, events, settings and views other modules may use. */
export const INVENTORY_PERMISSIONS = definePermissions([
  {
    code: 'inventory:room:read',
    description: 'Read room types and rooms',
    scopes: ['organization', 'property'],
  },
  {
    code: 'inventory:room:write',
    description: 'Create and change room types, rooms and sellable inventory',
    scopes: ['organization', 'property'],
  },
  {
    code: 'inventory:availability:read',
    description: 'Search availability, rates and restrictions',
    scopes: ['organization', 'property'],
  },
  {
    code: 'inventory:rate:write',
    description: 'Create rate plans and change rates',
    scopes: ['organization', 'property'],
  },
  {
    code: 'inventory:restriction:write',
    description: 'Change restrictions (minimum and maximum stay, closed to arrival, stop sell)',
    scopes: ['organization', 'property'],
  },
]);

/** Hold lifetime (§6.1: longer than the expected payment time; payments arrive in Tier 3). */
export const HOLD_TTL_SECONDS = defineSetting({
  key: 'inventory.hold_ttl_seconds',
  description: 'Seconds an inventory hold lasts before it expires (default 900)',
  schema: z.number().int().min(60).max(86_400),
  defaultValue: 900,
  levels: ['template', 'organization', 'property'],
});

const holdEvent = z.strictObject({
  hold_id: z.string().uuid(),
  reservation_ref: z.string().uuid(),
  room_type_id: z.string().uuid(),
  arrival: z.string(),
  departure: z.string(),
  quantity: z.number().int(),
});
export const HoldPlaced = defineEvent({
  type: 'inventory.hold.placed',
  version: 1,
  schema: holdEvent,
});
export const HoldCommitted = defineEvent({
  type: 'inventory.hold.committed',
  version: 1,
  schema: holdEvent,
});
export const HoldReleased = defineEvent({
  type: 'inventory.hold.released',
  version: 1,
  schema: holdEvent,
});
export const HoldExpired = defineEvent({
  type: 'inventory.hold.expired',
  version: 1,
  schema: holdEvent,
});
export const HoldReturned = defineEvent({
  type: 'inventory.hold.returned',
  version: 1,
  schema: holdEvent,
});
export const AvailabilityChanged = defineEvent({
  type: 'inventory.availability.changed',
  version: 1,
  schema: z.strictObject({
    room_type_id: z.string().uuid(),
    from: z.string(),
    to: z.string(),
  }),
});
export const RoomCreated = defineEvent({
  type: 'inventory.room.created',
  version: 1,
  schema: z.strictObject({ room_id: z.string().uuid(), room_type_id: z.string().uuid() }),
});
export const RoomUpdated = defineEvent({
  type: 'inventory.room.updated',
  version: 1,
  schema: z.strictObject({
    room_id: z.string().uuid(),
    room_type_id: z.string().uuid(),
    status: z.enum(['active', 'inactive']),
    version: z.number().int(),
  }),
});
export const RateChanged = defineEvent({
  type: 'rate.rate.changed',
  version: 1,
  schema: z.strictObject({
    rate_plan_id: z.string().uuid(),
    room_type_id: z.string().uuid(),
    from: z.string(),
    to: z.string(),
  }),
});
export const RestrictionChanged = defineEvent({
  type: 'rate.restriction.changed',
  version: 1,
  schema: z.strictObject({
    rate_plan_id: z.string().uuid(),
    room_type_id: z.string().uuid(),
    from: z.string(),
    to: z.string(),
  }),
});

export interface RoomTypeView {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly max_occupancy: number;
  readonly status: 'active' | 'inactive';
  readonly version: number;
}
export interface RoomView {
  readonly id: string;
  readonly room_type_id: string;
  readonly number: string;
  readonly floor: string | null;
  readonly status: 'active' | 'inactive';
  readonly version: number;
}
export interface RatePlanView {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly currency: string;
  readonly status: 'active' | 'inactive';
  readonly version: number;
}
export interface NightAvailability {
  readonly date: string;
  readonly total: number;
  readonly held: number;
  readonly available: number;
  readonly rate: string | null;
  readonly closed_to_arrival: boolean;
  readonly stop_sell: boolean;
  readonly min_stay: number | null;
  readonly max_stay: number | null;
}
export interface AvailabilityView {
  readonly room_type_id: string;
  readonly room_type_code: string;
  readonly rate_plan_id: string | null;
  readonly currency: string | null;
  readonly nights: readonly NightAvailability[];
  /** All nights available, no stop sell, arrival not closed, length within min/max stay, every night priced (when a rate plan is given). */
  readonly bookable: boolean;
  /** Sum of nightly rates (decimal string), or null without a rate plan or with an unpriced night. */
  readonly total_amount: string | null;
  readonly reasons: readonly string[];
}

/** The hold interface for B2 (module map B1: place, commit, release, return; §6.1). */
export interface HoldRequest {
  readonly holdId: string;
  readonly reservationRef: string;
  readonly propertyId: string;
  readonly roomTypeId: string;
  readonly arrival: string;
  readonly departure: string;
  readonly quantity: number;
}
export interface HoldView {
  readonly id: string;
  readonly reservation_ref: string;
  readonly room_type_id: string;
  readonly arrival: string;
  readonly departure: string;
  readonly quantity: number;
  readonly status: 'held' | 'committed' | 'released' | 'expired' | 'returned';
  readonly expires_at: string;
}
