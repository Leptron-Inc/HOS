import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Every financial write must pass the posting gate (night audit: the day close freezes the day and the
 * snapshot is computed under the freeze). This pins today's write sites in the three modules that own
 * them, so a new one cannot be added without this test failing and the gate being considered.
 */
const read = (relative: string): string =>
  readFileSync(fileURLToPath(new URL(`../../src/modules/${relative}`, import.meta.url)), 'utf8');
const count = (text: string, needle: string): number => text.split(needle).length - 1;

describe('posting gate coverage', () => {
  it('folio: every place a posting is written is behind the gate', () => {
    const folio = read('folio/folio.service.ts');
    // room charges (postDueRoomCharges), the shared insert (manual, reversal, transfer), the payment consumer
    expect(count(folio, "insertInto('app.fol_posting')")).toBe(3);
    // postDueRoomCharges, addPosting, reverse, transfer, recordPaymentPosting
    expect(count(folio, 'postingGate(tx')).toBe(5);
  });

  it('payment: captures and refunds are behind the gate', () => {
    const payment = read('payment/payment.service.ts');
    // offline capture, online start (pending: not a financial posting), online completion, refund, refund settle
    expect(count(payment, "insertInto('app.pay_payment')")).toBe(2);
    expect(count(payment, "updateTable('app.pay_payment')")).toBe(2); // completion, refunded amount
    expect(count(payment, "insertInto('app.pay_refund')")).toBe(1);
    expect(count(payment, "updateTable('app.pay_refund')")).toBe(1);
    // recordOffline, completeOnline, refund, settleOnlineRefund
    expect(count(payment, 'postingGate(tx')).toBe(4);
  });

  it('reservation: check-in and check-out are behind the gate', () => {
    const reservation = read('reservation/reservation.service.ts');
    expect(count(reservation, 'postingGate(tx')).toBe(2);
  });
});
