import { defineEvent, z } from '../../../kernel/public.js';
import { definePermissions } from '../../iam/public/permissions.js';

/** F1 public interface (F-15): permissions, events and views. */
export const FOLIO_PERMISSIONS = definePermissions([
  {
    code: 'folio:read',
    description: 'Read folios and their postings',
    scopes: ['organization', 'property'],
  },
  {
    code: 'folio:posting:manual',
    description: 'Post manual charges to a folio (module map F1)',
    scopes: ['organization', 'property'],
  },
  {
    code: 'folio:posting:adjust',
    description:
      'Post allowances and reverse postings (module map F1; approval rules pending Q-15)',
    scopes: ['organization', 'property'],
  },
  {
    code: 'folio:posting:backdate',
    description:
      'Post a charge or allowance to an earlier, closed business date, with a reason (night audit, TQ-04)',
    scopes: ['organization', 'property'],
  },
  {
    code: 'folio:transfer',
    description: 'Transfer a posting to another folio (module map F1)',
    scopes: ['organization', 'property'],
  },
  {
    code: 'folio:close',
    description: 'Close a settled folio',
    scopes: ['organization', 'property'],
  },
]);

const postingEvent = z.strictObject({
  folio_id: z.string().uuid(),
  posting_id: z.string().uuid(),
  reservation_id: z.string().uuid(),
  kind: z.string(),
  amount: z.string(),
  currency: z.string(),
  /** Additive (v1-compatible, M9): the posting's business date. */
  business_date: z.string().optional(),
  /** Additive (v1-compatible, M9): for a reversal, the kind of the posting it reverses. */
  corrected_kind: z.string().optional(),
});
export const PostingCreated = defineEvent({
  type: 'folio.posting.created',
  version: 1,
  schema: postingEvent,
});
export const PostingReversed = defineEvent({
  type: 'folio.posting.reversed',
  version: 1,
  schema: postingEvent,
});
export const FolioTransferred = defineEvent({
  type: 'folio.transferred',
  version: 1,
  schema: z.strictObject({
    posting_id: z.string().uuid(),
    from_folio_id: z.string().uuid(),
    to_folio_id: z.string().uuid(),
    amount: z.string(),
  }),
});
export const FolioClosed = defineEvent({
  type: 'folio.closed',
  version: 1,
  schema: z.strictObject({ folio_id: z.string().uuid(), reservation_id: z.string().uuid() }),
});

export interface PostingView {
  readonly id: string;
  readonly kind:
    | 'room_charge'
    | 'charge'
    | 'allowance'
    | 'reversal'
    | 'transfer_out'
    | 'transfer_in'
    | 'payment'
    | 'refund';
  readonly description: string;
  readonly amount: string;
  readonly currency: string;
  readonly business_date: string;
  readonly source: 'automatic' | 'manual';
  readonly corrects_posting_id: string | null;
  readonly corrected: boolean;
  readonly reason: string | null;
  readonly tax_status: 'not_calculated';
  readonly created_at: string;
}
export interface FolioView {
  readonly id: string;
  readonly reservation_id: string;
  readonly guest_id: string;
  readonly currency: string;
  readonly status: 'open' | 'closed';
  readonly version: number;
  readonly postings: readonly PostingView[];
  /** Exact decimal sums from the database. Payments arrive from M5 (Tier 3); none are posted yet. */
  readonly summary: {
    readonly charges: string;
    readonly allowances: string;
    readonly payments: string;
    readonly balance: string;
  };
}
