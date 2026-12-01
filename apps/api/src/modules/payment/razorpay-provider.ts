import { createHmac, timingSafeEqual } from 'node:crypto';
import { PaymentProviderError, type PaymentProvider } from './providers.js';

/**
 * Razorpay adapter for the provider-neutral PaymentProvider contract (evaluation for the Indian
 * launch market; U-008 open, not selected). Implemented from Razorpay's documentation, verified
 * 2026-11-29 (docs/drafts/SPEC_M5_PAYMENTS.md §4):
 *  - orders: POST /v1/orders with amount in the currency subunit and currency; HTTP Basic auth
 *    with the key id and key secret (server side only);
 *  - Standard Checkout completion: HMAC-SHA256 hex of `order_id|razorpay_payment_id` keyed with
 *    the key secret, compared with `razorpay_signature`, using the order id HOS created (never the
 *    one returned by the client).
 * NOT verified on an official page: the refund endpoint path `POST /v1/payments/{id}/refund` and
 * its response statuses. EXTERNALLY UNVERIFIED: tested only against a local HTTP double; no live or
 * test-mode Razorpay account has been used. Not wired into any environment: credentials must come
 * from P4 connector credential references (Secrets Manager), not configuration files.
 */
export interface RazorpayOptions {
  readonly keyId: string;
  readonly keySecret: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: (input: string, init: RequestInit) => Promise<Response>;
}

export class RazorpayProvider implements PaymentProvider {
  readonly name = 'razorpay';

  constructor(private readonly options: RazorpayOptions) {
    if (!options.keyId.startsWith('rzp_') || options.keySecret.length < 8)
      throw new Error('razorpay key id and secret expected');
  }

  async createOrder(input: { paymentId: string; amountMinor: bigint; currency: string }) {
    if (input.amountMinor > BigInt(Number.MAX_SAFE_INTEGER))
      throw new PaymentProviderError('amount_too_large');
    const order = await this.call<{ id?: unknown; status?: unknown }>('POST', '/v1/orders', {
      amount: Number(input.amountMinor),
      currency: input.currency,
      receipt: input.paymentId.slice(0, 40),
    });
    if (typeof order.id !== 'string' || !order.id.startsWith('order_'))
      throw new PaymentProviderError('razorpay_order_invalid');
    return {
      orderRef: order.id,
      client: {
        key: this.options.keyId,
        order_id: order.id,
        amount: input.amountMinor.toString(),
        currency: input.currency,
      },
    };
  }

  verifyCompletion(input: { orderRef: string; proof: Readonly<Record<string, string>> }) {
    const paymentId = input.proof.razorpay_payment_id ?? '';
    const signature = input.proof.razorpay_signature ?? '';
    if (!paymentId.startsWith('pay_') || !/^[0-9a-f]{64}$/.test(signature))
      return Promise.resolve({ ok: false as const, code: 'signature_invalid' });
    const expected = createHmac('sha256', this.options.keySecret)
      .update(`${input.orderRef}|${paymentId}`)
      .digest('hex');
    const ok = timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
    return Promise.resolve(
      ok
        ? { ok: true as const, paymentRef: paymentId }
        : { ok: false as const, code: 'signature_invalid' },
    );
  }

  async refund(input: { paymentRef: string; amountMinor: bigint; refundId: string }) {
    // UNVERIFIED endpoint (see header). Partial refunds are documented; refund states are
    // pending, processed (final) and failed.
    const refund = await this.call<{ id?: unknown; status?: unknown }>(
      'POST',
      `/v1/payments/${encodeURIComponent(input.paymentRef)}/refund`,
      { amount: Number(input.amountMinor), notes: { hos_refund_id: input.refundId } },
    );
    const status =
      refund.status === 'processed'
        ? 'succeeded'
        : refund.status === 'failed'
          ? 'failed'
          : 'pending';
    return { status, refundRef: typeof refund.id === 'string' ? refund.id : null } as const;
  }

  private async call<T>(method: 'POST' | 'GET', path: string, body: unknown): Promise<T> {
    const fetchFn = this.options.fetchFn ?? fetch;
    const response = await fetchFn(`${this.options.baseUrl ?? 'https://api.razorpay.com'}${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${this.options.keyId}:${this.options.keySecret}`).toString('base64')}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    });
    if (response.status >= 400 && response.status < 500)
      throw new PaymentProviderError(`razorpay_${response.status}`);
    if (!response.ok) throw new Error(`razorpay unavailable (${response.status})`); // transient: retried
    return (await response.json()) as T;
  }
}
