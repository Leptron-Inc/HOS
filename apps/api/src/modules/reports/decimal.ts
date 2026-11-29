/** Exact decimal arithmetic for report figures: amounts are scaled integers with four decimals. */

export const SCALE = 10_000n;

export function toScaled(value: string): bigint {
  const negative = value.startsWith('-');
  const [whole = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const scaled = BigInt(whole) * SCALE + BigInt(`${fraction}0000`.slice(0, 4));
  return negative ? -scaled : scaled;
}

export function fromScaled(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  let fraction = (abs % SCALE).toString().padStart(4, '0');
  while (fraction.length > 2 && fraction.endsWith('0')) fraction = fraction.slice(0, -1);
  return `${negative ? '-' : ''}${abs / SCALE}.${fraction}`;
}

/** a / b in scaled units, rounded half away from zero; null when b is zero. */
export function divide(a: bigint, b: bigint): bigint | null {
  if (b === 0n) return null;
  const numerator = a * SCALE;
  const negative = numerator < 0n !== b < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = b < 0n ? -b : b;
  const q = (2n * n + d) / (2n * d);
  return negative ? -q : q;
}

export const money = (value: bigint | null): string | null =>
  value === null ? null : fromScaled(value);

export function percent(part: number, whole: number): string | null {
  if (whole === 0) return null;
  return (Math.round((part / whole) * 10_000) / 100).toFixed(2);
}
