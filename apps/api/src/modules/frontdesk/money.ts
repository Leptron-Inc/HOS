/** Exact decimal sums at four decimals (the scale of every HOS amount), as integers. */
const SCALE = 10_000n;

export function toScaled(value: string): bigint {
  const negative = value.startsWith('-');
  const [whole = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const n = BigInt(whole) * SCALE + BigInt(fraction.padEnd(4, '0').slice(0, 4));
  return negative ? -n : n;
}

export function fromScaled(value: bigint): string {
  const negative = value < 0n;
  const a = negative ? -value : value;
  return `${negative ? '-' : ''}${(a / SCALE).toString()}.${(a % SCALE).toString().padStart(4, '0')}`;
}

export const isZero = (value: string): boolean => toScaled(value) === 0n;

/** Stable JSON (sorted keys): the same figures always give the same text, hence the same checksum. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(record[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
