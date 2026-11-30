import { defineEvent, z } from '../../../kernel/public.js';
import { definePermissions } from '../../iam/public/permissions.js';

/** M5 public interface (F-15): permissions, events and views. */
export const PAYMENT_PERMISSIONS = definePermissions([
  {
    code: 'payment:read',
    description: 'Read payments and refunds',
    scopes: ['organization', 'property'],
  },
  {
    code: 'payment:offline:record',
    description: 'Record offline payments: cash, card terminal, bank transfer (module map M5)',
    scopes: ['organization', 'property'],
  },
  {
    code: 'payment:online:create',
    description: 'Start an online payment through a payment provider',
    scopes: ['organization', 'property'],
  },
  {
    code: 'payment:refund',
    description: 'Refund a captured payment (module map M5; approval rules pending Q-15)',
    scopes: ['organization', 'property'],
  },
]);

const paymentEvent = z.strictObject({
  payment_id: z.string().uuid(),
  folio_id: z.string().uuid(),
  reservation_id: z.string().uuid(),
  method: z.string(),
  amount: z.string(),
  currency: z.string(),
  /** The property's calendar date (P8 time zone) when it happened; optional, v1-compatible. */
  business_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
});
export const PaymentCaptured = defineEvent({
  type: 'payment.captured',
  version: 1,
  schema: paymentEvent,
});
export const PaymentFailed = defineEvent({
  type: 'payment.failed',
  version: 1,
  schema: paymentEvent,
});
export const PaymentRefunded = defineEvent({
  type: 'payment.refunded',
  version: 1,
  schema: paymentEvent.extend({ refund_id: z.string().uuid() }),
});

export interface PaymentView {
  readonly id: string;
  readonly folio_id: string;
  readonly reservation_id: string;
  readonly method: 'cash' | 'card_terminal' | 'bank_transfer' | 'online';
  readonly provider: string | null;
  readonly amount: string;
  readonly currency: string;
  readonly status: 'pending' | 'captured' | 'failed' | 'cancelled';
  readonly refunded_amount: string;
  readonly reference: string | null;
  readonly failure_code: string | null;
  readonly captured_at: string | null;
  readonly version: number;
  readonly created_at: string;
}
export interface RefundView {
  readonly id: string;
  readonly payment_id: string;
  readonly amount: string;
  readonly currency: string;
  readonly status: 'pending' | 'succeeded' | 'failed';
  readonly reason: string;
  readonly failure_code: string | null;
  readonly created_at: string;
}
/** What the client needs to complete an online payment with the provider (no secrets). */
export interface OnlinePaymentStart {
  readonly payment: PaymentView;
  readonly provider: string;
  readonly client: Readonly<Record<string, string>>;
}
