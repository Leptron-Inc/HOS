import type { Generated, ModuleManifest } from '../../kernel/public.js';

const versioned = {
  version: 'internal',
  created_at: 'internal',
  created_by: 'internal',
  updated_at: 'internal',
  updated_by: 'internal',
} as const;

/** M5 Payment Management: table manifest (B-05). No card data is ever stored (D-022). */
export const PAYMENT_MANIFEST: ModuleManifest = {
  module: 'pay',
  prefix: 'pay_',
  tables: [
    {
      table: 'app.pay_payment',
      scope: 'property',
      retention: 'operational',
      history: 'app.pay_payment_history',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        folio_id: 'internal',
        reservation_id: 'internal',
        method: 'internal',
        provider: 'internal',
        provider_order_ref: 'internal',
        provider_payment_ref: 'internal',
        amount: 'internal',
        currency: 'internal',
        status: 'internal',
        refunded_amount: 'internal',
        reference: 'internal',
        failure_code: 'internal',
        captured_at: 'internal',
        business_date: 'internal',
        request_fingerprint: 'internal',
        ...versioned,
      },
    },
    {
      table: 'app.pay_refund',
      scope: 'property',
      retention: 'operational',
      history: 'app.pay_refund_history',
      columns: {
        id: 'internal',
        organization_id: 'internal',
        property_id: 'internal',
        payment_id: 'internal',
        amount: 'internal',
        currency: 'internal',
        status: 'internal',
        provider_refund_ref: 'internal',
        reason: 'internal',
        failure_code: 'internal',
        business_date: 'internal',
        ...versioned,
      },
    },
    {
      table: 'app.pay_idempotency_key',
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
export type PaymentMethod = 'cash' | 'card_terminal' | 'bank_transfer' | 'online';
export type PaymentStatus = 'pending' | 'captured' | 'failed' | 'cancelled';

export interface PaymentTables {
  'app.pay_payment': Versioned & {
    id: string;
    organization_id: string;
    property_id: string;
    folio_id: string;
    reservation_id: string;
    method: PaymentMethod;
    provider: string | null;
    provider_order_ref: string | null;
    provider_payment_ref: string | null;
    amount: string;
    currency: string;
    status: PaymentStatus;
    refunded_amount: Generated<string>;
    reference: string | null;
    failure_code: string | null;
    captured_at: Date | null;
    business_date: string | null;
    request_fingerprint: Buffer | null;
  };
  'app.pay_refund': Versioned & {
    id: string;
    organization_id: string;
    property_id: string;
    payment_id: string;
    amount: string;
    currency: string;
    status: 'pending' | 'succeeded' | 'failed';
    provider_refund_ref: string | null;
    reason: string;
    failure_code: string | null;
    business_date: string | null;
  };
}
