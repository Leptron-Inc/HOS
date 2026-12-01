import { describe, expect, it } from 'vitest';
import {
  divide,
  fromScaled,
  money,
  percent,
  SCALE,
  toScaled,
} from '../../src/modules/reports/decimal.js';

describe('report decimals', () => {
  it('round-trips amounts exactly, with at least two decimals shown', () => {
    expect(fromScaled(toScaled('3000'))).toBe('3000.00');
    expect(fromScaled(toScaled('3000.0000'))).toBe('3000.00');
    expect(fromScaled(toScaled('0.1250'))).toBe('0.125');
    expect(fromScaled(toScaled('-200.5'))).toBe('-200.50');
    expect(fromScaled(toScaled('-0.0001'))).toBe('-0.0001');
    expect(fromScaled(0n)).toBe('0.00');
  });

  it('adds without floating-point error', () => {
    const sum = toScaled('0.1') + toScaled('0.2');
    expect(fromScaled(sum)).toBe('0.30');
  });

  it('divides rounding half away from zero at four decimals', () => {
    expect(money(divide(toScaled('10000'), 3n * SCALE))).toBe('3333.3333');
    expect(money(divide(toScaled('20000'), 3n * SCALE))).toBe('6666.6667');
    expect(money(divide(toScaled('-20000'), 3n * SCALE))).toBe('-6666.6667');
    expect(money(divide(toScaled('9000'), 3n * SCALE))).toBe('3000.00');
    expect(money(divide(toScaled('1'), 8n * SCALE))).toBe('0.125');
  });

  it('has no answer when the divisor is zero', () => {
    expect(divide(toScaled('100'), 0n)).toBeNull();
    expect(money(null)).toBeNull();
    expect(percent(5, 0)).toBeNull();
  });

  it('computes percentages with two decimals', () => {
    expect(percent(3, 6)).toBe('50.00');
    expect(percent(1, 3)).toBe('33.33');
    expect(percent(2, 3)).toBe('66.67');
    expect(percent(0, 6)).toBe('0.00');
    expect(percent(6, 6)).toBe('100.00');
  });
});
