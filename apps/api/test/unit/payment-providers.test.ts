import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PaymentProviderError,
  RazorpayProvider,
  TestPaymentProvider,
  toMinorUnits,
} from '../../src/modules/payment/public/index.js';

const SECRET = 'test_secret_1234';

function razorpayDouble(responses: { status: number; body: unknown }[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const provider = new RazorpayProvider({
    keyId: 'rzp_test_abc',
    keySecret: SECRET,
    fetchFn: (url, init) => {
      calls.push({ url, init });
      const next = responses.shift() ?? { status: 500, body: {} };
      return Promise.resolve(new Response(JSON.stringify(next.body), { status: next.status }));
    },
  });
  return { provider, calls };
}

describe('currency minor units (provider-neutral)', () => {
  it('converts by the currency exponent and refuses sub-unit amounts', () => {
    expect(toMinorUnits('5000.5000', 'INR')).toBe(500050n);
    expect(toMinorUnits('1200', 'JPY')).toBe(1200n);
    expect(() => toMinorUnits('10.123', 'INR')).toThrow(PaymentProviderError);
    expect(() => toMinorUnits('10.5', 'JPY')).toThrow(PaymentProviderError);
  });
});

describe('Razorpay adapter (against a local HTTP double; externally unverified)', () => {
  it('creates an order in subunits with Basic auth and hands the client only public values', async () => {
    const { provider, calls } = razorpayDouble([
      { status: 200, body: { id: 'order_123', status: 'created' } },
    ]);
    const order = await provider.createOrder({
      paymentId: 'p-1',
      amountMinor: 500050n,
      currency: 'INR',
    });
    expect(order.orderRef).toBe('order_123');
    expect(order.client).toEqual({
      key: 'rzp_test_abc',
      order_id: 'order_123',
      amount: '500050',
      currency: 'INR',
    });
    expect(JSON.stringify(order.client)).not.toContain(SECRET);
    expect(calls[0]?.url).toBe('https://api.razorpay.com/v1/orders');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe(
      `Basic ${Buffer.from(`rzp_test_abc:${SECRET}`).toString('base64')}`,
    );
    expect(JSON.parse(calls[0]?.init.body as string)).toMatchObject({
      amount: 500050,
      currency: 'INR',
    });
  });

  it('verifies the checkout signature against the server order id only', async () => {
    const { provider } = razorpayDouble([]);
    const sign = (order: string, pay: string) =>
      createHmac('sha256', SECRET).update(`${order}|${pay}`).digest('hex');
    const good = {
      razorpay_payment_id: 'pay_9',
      razorpay_signature: sign('order_123', 'pay_9'),
      razorpay_order_id: 'order_123',
    };
    expect(await provider.verifyCompletion({ orderRef: 'order_123', proof: good })).toEqual({
      ok: true,
      paymentRef: 'pay_9',
    });
    // A signature for another order (the client cannot choose the order) is refused.
    const otherOrder = {
      ...good,
      razorpay_signature: sign('order_999', 'pay_9'),
      razorpay_order_id: 'order_999',
    };
    expect((await provider.verifyCompletion({ orderRef: 'order_123', proof: otherOrder })).ok).toBe(
      false,
    );
    expect(
      (
        await provider.verifyCompletion({
          orderRef: 'order_123',
          proof: { razorpay_payment_id: 'pay_9' },
        })
      ).ok,
    ).toBe(false);
  });

  it('maps refund states and separates client errors (final) from server errors (retry)', async () => {
    const { provider } = razorpayDouble([
      { status: 200, body: { id: 'rfnd_1', status: 'processed' } },
      { status: 200, body: { id: 'rfnd_2', status: 'pending' } },
      { status: 400, body: { error: { code: 'BAD_REQUEST_ERROR' } } },
      { status: 503, body: {} },
    ]);
    const req = { paymentRef: 'pay_9', amountMinor: 1000n, refundId: 'r-1' };
    expect(await provider.refund(req)).toEqual({ status: 'succeeded', refundRef: 'rfnd_1' });
    expect(await provider.refund(req)).toEqual({ status: 'pending', refundRef: 'rfnd_2' });
    await expect(provider.refund(req)).rejects.toBeInstanceOf(PaymentProviderError);
    await expect(provider.refund(req)).rejects.not.toBeInstanceOf(PaymentProviderError);
  });

  it('the local test provider signs and verifies like a gateway', async () => {
    const test = new TestPaymentProvider('s3cret');
    const order = await test.createOrder({ paymentId: 'abc', amountMinor: 100n, currency: 'INR' });
    const proof = test.simulateCheckout(order.orderRef);
    expect((await test.verifyCompletion({ orderRef: order.orderRef, proof })).ok).toBe(true);
    expect((await test.verifyCompletion({ orderRef: 'test_order_other', proof })).ok).toBe(false);
  });
});
