import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * Provider-neutral payment gateway contract (D-011; U-008 open). M5 owns the payment lifecycle;
 * a provider only creates an order, verifies a completed payment and refunds. Card data never
 * reaches HOS (D-022): the client completes payment on the provider's hosted checkout and HOS
 * receives references and a signature it verifies server-side.
 */
export interface PaymentProvider {
  readonly name: string;
  createOrder(input: {
    paymentId: string;
    amountMinor: bigint;
    currency: string;
  }): Promise<{ orderRef: string; client: Record<string, string> }>;
  /** Verifies the client's completion proof against the order created by HOS (never trusts client order IDs). */
  verifyCompletion(input: {
    orderRef: string;
    proof: Readonly<Record<string, string>>;
  }): Promise<{ ok: true; paymentRef: string } | { ok: false; code: string }>;
  refund(input: { paymentRef: string; amountMinor: bigint; refundId: string }): Promise<{
    status: 'succeeded' | 'pending' | 'failed';
    refundRef: string | null;
    code?: string;
  }>;
}

export class PaymentProviderError extends Error {
  constructor(readonly code: string) {
    super(`payment provider error: ${code}`);
    this.name = 'PaymentProviderError';
  }
}

/** Minor units of a currency (ISO 4217 via the runtime's data; for example INR 2, JPY 0). */
export function minorDigits(currency: string): number {
  return (
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}

/** A decimal amount ('1234.5000') in the currency's minor units, refusing sub-unit remainders. */
export function toMinorUnits(amount: string, currency: string): bigint {
  const digits = minorDigits(currency);
  const [whole = '0', fraction = ''] = amount.split('.');
  const padded = fraction.padEnd(4, '0');
  if (/[1-9]/.test(padded.slice(digits)))
    throw new PaymentProviderError('amount_not_representable');
  return BigInt(whole) * 10n ** BigInt(digits) + BigInt(padded.slice(0, digits) || '0');
}

/**
 * LOCAL TEST PROVIDER (development and automated tests only; never a real gateway). It simulates
 * the order → hosted checkout → signed completion → refund flow: the "client" proves completion
 * with an HMAC over `orderRef|paymentRef`, like real gateways do, so HOS's verification path is
 * exercised. `decline` in the proof simulates a declined payment.
 */
export class TestPaymentProvider implements PaymentProvider {
  readonly name = 'test';
  private readonly orders = new Map<string, bigint>();

  constructor(private readonly secret: string = randomUUID()) {}

  createOrder(input: { paymentId: string; amountMinor: bigint; currency: string }) {
    const orderRef = `test_order_${input.paymentId.replaceAll('-', '').slice(0, 20)}`;
    this.orders.set(orderRef, input.amountMinor);
    return Promise.resolve({
      orderRef,
      client: {
        order_id: orderRef,
        amount: input.amountMinor.toString(),
        currency: input.currency,
      },
    });
  }

  /** What the simulated hosted checkout returns to the browser on success (tests use this). */
  simulateCheckout(orderRef: string): Record<string, string> {
    const paymentRef = `test_pay_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    return { payment_ref: paymentRef, signature: this.sign(`${orderRef}|${paymentRef}`) };
  }

  verifyCompletion(input: { orderRef: string; proof: Readonly<Record<string, string>> }) {
    if (input.proof.decline === 'true')
      return Promise.resolve({ ok: false as const, code: 'declined' });
    const paymentRef = input.proof.payment_ref ?? '';
    const expected = Buffer.from(this.sign(`${input.orderRef}|${paymentRef}`));
    const given = Buffer.from(input.proof.signature ?? '');
    if (paymentRef === '' || given.length !== expected.length || !timingSafeEqual(given, expected))
      return Promise.resolve({ ok: false as const, code: 'signature_invalid' });
    return Promise.resolve({ ok: true as const, paymentRef });
  }

  refund(input: { paymentRef: string; amountMinor: bigint; refundId: string }) {
    return Promise.resolve({
      status: 'succeeded' as const,
      refundRef: `test_refund_${input.refundId.replaceAll('-', '').slice(0, 20)}`,
    });
  }

  private sign(value: string): string {
    return createHmac('sha256', this.secret).update(value).digest('hex');
  }
}
