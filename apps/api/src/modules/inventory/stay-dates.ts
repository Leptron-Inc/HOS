import { ValidationError } from '../../kernel/public.js';

/**
 * Stay dates are property-local calendar dates ('YYYY-MM-DD'), never instants (E-11). Nights of a
 * stay are arrival ≤ night < departure. Amounts are decimal strings with at most 4 decimals (E-06);
 * they are added exactly (scaled integers), never as JavaScript floating-point numbers.
 */
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_STAY_NIGHTS = 90;

function parse(value: string, path: string): number {
  const time = DATE.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value)
    throw new ValidationError([{ path, message: 'must be a calendar date YYYY-MM-DD' }]);
  return time;
}

export function addDays(date: string, days: number): string {
  return new Date(parse(date, 'date') + days * 86_400_000).toISOString().slice(0, 10);
}

/** Every night in [from, to); refuses an empty or over-long range. */
export function nightsBetween(from: string, to: string, maxNights: number): string[] {
  const start = parse(from, 'from');
  const end = parse(to, 'to');
  const count = Math.round((end - start) / 86_400_000);
  if (count < 1) throw new ValidationError([{ path: 'to', message: 'must be after from' }]);
  if (count > maxNights)
    throw new ValidationError([{ path: 'to', message: `at most ${maxNights} nights` }]);
  return Array.from({ length: count }, (_, i) => addDays(from, i));
}

/**
 * Keeps the nights that fall on the given weekdays (0 = Sunday to 6 = Saturday; the date is a calendar
 * date, so no time zone applies). Used to set weekday and weekend rates or restrictions in one request.
 */
export function onWeekdays(nights: string[], weekdays?: readonly number[]): string[] {
  if (weekdays === undefined) return nights;
  const kept = nights.filter((n) => weekdays.includes(new Date(`${n}T00:00:00Z`).getUTCDay()));
  if (kept.length === 0)
    throw new ValidationError([
      { path: 'weekdays', message: 'no night in the period falls on those days' },
    ]);
  return kept;
}

export function validateStay(arrival: string, departure: string): string[] {
  try {
    return nightsBetween(arrival, departure, MAX_STAY_NIGHTS);
  } catch (error) {
    if (error instanceof ValidationError)
      throw new ValidationError(
        error.errors.map((e) => ({
          path: e.path === 'from' ? 'arrival' : 'departure',
          message: e.message.replace('from', 'arrival'),
        })),
      );
    throw error;
  }
}

const SCALE = 10_000n;
const AMOUNT = /^\d{1,30}(\.\d{1,4})?$/;

export function isAmount(value: string): boolean {
  return AMOUNT.test(value);
}

function scaled(value: string): bigint {
  if (!AMOUNT.test(value)) throw new Error(`not an amount: ${value}`);
  const [whole = '0', fraction = ''] = value.split('.');
  return BigInt(whole) * SCALE + BigInt(fraction.padEnd(4, '0'));
}

/** Exact decimal addition of two non-negative amounts; the result has 4 decimals. */
export function decimalAdd(a: string, b: string): string {
  const sum = scaled(a) + scaled(b);
  const whole = sum / SCALE;
  const fraction = (sum % SCALE).toString().padStart(4, '0');
  return `${whole.toString()}.${fraction}`;
}
