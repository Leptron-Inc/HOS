import { describe, expect, it } from 'vitest';
import { canonical, fromScaled, toScaled } from '../../src/modules/frontdesk/money.js';
import { buildReconciliation, startOfDay } from '../../src/modules/frontdesk/nightaudit.service.js';

describe('night audit figures', () => {
  const postings = [
    { currency: 'INR', kind: 'room_charge', amount: '5000.0000' },
    { currency: 'INR', kind: 'charge', amount: '700.0000' },
    { currency: 'INR', kind: 'allowance', amount: '-200.0000' },
    { currency: 'INR', kind: 'reversal', amount: '-700.0000' },
    { currency: 'INR', kind: 'payment', amount: '-2000.0000' },
    { currency: 'INR', kind: 'refund', amount: '500.0000' },
  ];

  it('adds exactly, per currency, with no floating point', () => {
    const r = buildReconciliation(
      '2027-01-01',
      'live',
      [
        ...postings,
        { currency: 'INR', kind: 'charge', amount: '0.1000' },
        { currency: 'INR', kind: 'charge', amount: '0.2000' },
      ],
      [{ currency: 'INR', captured: '2000.0000', refunded: '500.0000' }],
      [],
    );
    expect(r.currencies).toEqual([
      {
        currency: 'INR',
        room_revenue: '5000.0000',
        other_charges: '700.3000',
        allowances: '-200.0000',
        adjustments: '-700.0000',
        net_revenue: '4800.3000',
        payments_posted: '2000.0000',
        refunds_posted: '500.0000',
      },
    ]);
    expect(r.discrepancies).toEqual([]);
  });

  it('reports a difference between what payments recorded and what the folios show, per currency', () => {
    const r = buildReconciliation(
      '2027-01-01',
      'live',
      postings,
      [
        { currency: 'INR', captured: '2500.0000', refunded: '500.0000' },
        { currency: 'USD', captured: '10.0000', refunded: '0.0000' },
      ],
      [],
    );
    expect(r.discrepancies.map((d) => [d.code, d.currency, d.expected, d.actual])).toEqual([
      ['payment_postings_mismatch', 'INR', '2500.0000', '2000.0000'],
      ['payment_postings_mismatch', 'USD', '10.0000', '0.0000'],
    ]);
  });

  it('sums outstanding balances per currency and counts only folios that owe something', () => {
    const r = buildReconciliation(
      '2027-01-01',
      'live',
      [],
      [],
      [
        { currency: 'INR', amount: '100.0000' },
        { currency: 'INR', amount: '0.0000' },
        { currency: 'INR', amount: '-30.0000' },
      ],
    );
    expect(r.outstanding_balances).toEqual([{ currency: 'INR', amount: '70.0000', folios: 2 }]);
  });

  it('does not depend on the order the postings arrive in', () => {
    const a = buildReconciliation('2027-01-01', 'snapshot', postings, [], []);
    const b = buildReconciliation('2027-01-01', 'snapshot', [...postings].reverse(), [], []);
    expect(canonical(a)).toBe(canonical(b));
  });

  it('states tax and outlet revenue as unavailable instead of inventing them', () => {
    const r = buildReconciliation('2027-01-01', 'live', [], [], []);
    expect(r.taxes.status).toBe('not_available');
    expect(r.outlet_revenue.status).toBe('not_integrated');
  });

  it('canonical JSON is stable under key order, and money round-trips', () => {
    expect(canonical({ b: 1, a: [{ d: 1, c: 2 }] })).toBe(canonical({ a: [{ c: 2, d: 1 }], b: 1 }));
    expect(fromScaled(toScaled('-12.5'))).toBe('-12.5000');
    expect(fromScaled(toScaled('0.0001'))).toBe('0.0001');
  });

  it('finds the first instant of a calendar date in the property’s own zone', () => {
    expect(startOfDay('2027-03-11', 'Asia/Kolkata').toISOString()).toBe('2027-03-10T18:30:00.000Z');
    expect(startOfDay('2027-03-11', 'Pacific/Honolulu').toISOString()).toBe(
      '2027-03-11T10:00:00.000Z',
    );
    expect(startOfDay('2027-03-11', 'UTC').toISOString()).toBe('2027-03-11T00:00:00.000Z');
    // A day with a daylight-saving jump still starts at local midnight (New York, 2027-03-14).
    expect(startOfDay('2027-03-14', 'America/New_York').toISOString()).toBe(
      '2027-03-14T05:00:00.000Z',
    );
  });
});
