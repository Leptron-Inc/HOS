import { describe, expect, it } from 'vitest';
import { ValidationError } from '../../src/kernel/public.js';
import {
  addDays,
  decimalAdd,
  isAmount,
  nightsBetween,
  validateStay,
} from '../../src/modules/inventory/stay-dates.js';

describe('B1 stay dates and amounts', () => {
  it('lists the nights of a stay as calendar dates, across month and leap-year ends', () => {
    expect(nightsBetween('2028-02-27', '2028-03-02', 90)).toEqual([
      '2028-02-27',
      '2028-02-28',
      '2028-02-29',
      '2028-03-01',
    ]);
    expect(addDays('2027-12-31', 1)).toBe('2028-01-01');
  });

  it('refuses empty, reversed, over-long and invalid stays', () => {
    expect(() => validateStay('2027-01-02', '2027-01-02')).toThrow(ValidationError);
    expect(() => validateStay('2027-01-03', '2027-01-01')).toThrow(ValidationError);
    expect(() => validateStay('2027-01-01', '2027-05-01')).toThrow(ValidationError);
    expect(() => validateStay('2027-02-30', '2027-03-02')).toThrow(ValidationError);
    expect(() => validateStay('27-01-01', '2027-01-02')).toThrow(ValidationError);
  });

  it('adds amounts exactly (no floating point)', () => {
    expect(decimalAdd('0.1', '0.2')).toBe('0.3000');
    expect(decimalAdd('4500.5', '4500.5000')).toBe('9001.0000');
    expect(decimalAdd('999999999999999999999999.9999', '0.0001')).toBe(
      '1000000000000000000000000.0000',
    );
    expect(isAmount('12.34567')).toBe(false);
    expect(isAmount('-1')).toBe(false);
    expect(isAmount('1e3')).toBe(false);
  });
});
