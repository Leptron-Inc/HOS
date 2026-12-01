import { defineEvent, z } from '../../../kernel/public.js';
import { definePermissions } from '../../iam/public/permissions.js';

/** O2 public interface (F-15): permissions, events and views. */
export const HOUSEKEEPING_PERMISSIONS = definePermissions([
  {
    code: 'housekeeping:read',
    description: 'Read room housekeeping status, tasks and lost and found',
    scopes: ['organization', 'property'],
  },
  {
    code: 'housekeeping:task:work',
    description: 'Start and complete housekeeping tasks assigned to oneself',
    scopes: ['organization', 'property'],
  },
  {
    code: 'housekeeping:task:assign',
    description: 'Create, assign and cancel housekeeping tasks (module map O2)',
    scopes: ['organization', 'property'],
  },
  {
    code: 'housekeeping:room_status:set',
    description: 'Set a room housekeeping status directly (module map O2)',
    scopes: ['organization', 'property'],
  },
  {
    code: 'housekeeping:inspection:approve',
    description: 'Inspect completed tasks: approve or send back (module map O2)',
    scopes: ['organization', 'property'],
  },
  {
    code: 'housekeeping:lost_found:manage',
    description: 'Log lost and found items and record their return or disposal',
    scopes: ['organization', 'property'],
  },
]);

export const RoomStatusChanged = defineEvent({
  type: 'housekeeping.room_status.changed',
  version: 1,
  schema: z.strictObject({
    room_id: z.string().uuid(),
    status: z.enum(['dirty', 'clean', 'inspected']),
    version: z.number().int(),
  }),
});
export const TaskCompleted = defineEvent({
  type: 'housekeeping.task.completed',
  version: 1,
  schema: z.strictObject({
    task_id: z.string().uuid(),
    room_id: z.string().uuid(),
    kind: z.string(),
  }),
});
export const InspectionCompleted = defineEvent({
  type: 'housekeeping.inspection.completed',
  version: 1,
  schema: z.strictObject({
    task_id: z.string().uuid(),
    room_id: z.string().uuid(),
    result: z.enum(['approved', 'rejected']),
  }),
});

export interface RoomStatusView {
  readonly room_id: string;
  readonly status: 'dirty' | 'clean' | 'inspected';
  readonly version: number;
  readonly updated_at: string | null;
}
export interface TaskView {
  readonly id: string;
  readonly room_id: string;
  readonly kind: 'checkout' | 'stayover' | 'deep_clean';
  readonly business_date: string;
  readonly reservation_id: string | null;
  readonly status: 'open' | 'in_progress' | 'completed' | 'inspected' | 'cancelled';
  readonly assigned_to: string | null;
  readonly notes: string | null;
  readonly completed_at: string | null;
  readonly version: number;
}
export interface LostItemView {
  readonly id: string;
  readonly room_id: string | null;
  readonly location: string | null;
  readonly description: string;
  readonly status: 'stored' | 'returned' | 'disposed';
  readonly outcome_note: string | null;
  readonly found_at: string;
  readonly version: number;
}
