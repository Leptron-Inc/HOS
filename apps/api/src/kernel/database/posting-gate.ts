import { StateConflictError } from '../errors.js';
import { isLockTimeout } from './errors.js';
import { kernelConnection, type TenantTx } from './tenant-transaction.js';

/**
 * The posting gate (night audit, financial consistency). Every financial write calls this first, inside
 * its own transaction: it takes the property's posting lock in SHARED mode (held to commit), reads the
 * authoritative open business date from the database, and refuses the write while the night audit has the
 * day frozen. The audit takes the same lock EXCLUSIVELY, so a write either commits before the freeze
 * (and is in the figures) or is refused until the date has advanced (and lands on the new date).
 *
 * Returns the open business date (`YYYY-MM-DD`), or null when the property has no business day yet and
 * trades on its calendar date. The date is never taken from a cache.
 */
export async function postingGate<DB>(
  tx: TenantTx<DB>,
  propertyId: string,
): Promise<string | null> {
  try {
    const { rows } = await kernelConnection(tx).query<{ d: string | null }>(
      'SELECT kernel.posting_gate($1::uuid)::text AS d',
      [propertyId],
    );
    return rows[0]?.d ?? null;
  } catch (error) {
    if (
      isLockTimeout(error) ||
      (error instanceof Error && error.message.includes('business_day_closing'))
    )
      throw new StateConflictError('frontdesk.business_day_closing');
    throw error;
  }
}

/**
 * Takes the property's posting lock EXCLUSIVELY (to commit): waits for every write that passed the gate to
 * commit and keeps new ones out. Used only by the night audit, in short transactions.
 */
export async function lockPostingExclusive<DB>(
  tx: TenantTx<DB>,
  propertyId: string,
  waitMs: number,
): Promise<void> {
  const connection = kernelConnection(tx);
  await connection.query(`SELECT set_config('lock_timeout', $1, true)`, [
    `${Math.max(1, waitMs)}ms`,
  ]);
  try {
    await connection.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1::text || '|posting|' || $2::text, 0))`,
      [tx.context.tenant.organizationId, propertyId],
    );
  } catch (error) {
    if (isLockTimeout(error)) throw new StateConflictError('frontdesk.posting_not_quiet');
    throw error;
  }
}

/**
 * Freezes the property's open business day for one audit run, for `seconds` of database time (extended by
 * calling it again). Returns the frozen date, or null if there is no open day or another live run holds
 * it. Call after `lockPostingExclusive` in the same transaction.
 */
export async function freezeBusinessDay<DB>(
  tx: TenantTx<DB>,
  propertyId: string,
  runId: string,
  seconds: number,
): Promise<string | null> {
  const { rows } = await kernelConnection(tx).query<{ d: string | null }>(
    'SELECT kernel.freeze_business_day($1::uuid, $2::uuid, $3::int)::text AS d',
    [propertyId, runId, seconds],
  );
  return rows[0]?.d ?? null;
}

/** Lifts the freeze a run holds (failed or superseded audit). Harmless if it holds none. */
export async function releaseBusinessDay<DB>(
  tx: TenantTx<DB>,
  propertyId: string,
  runId: string,
): Promise<void> {
  await kernelConnection(tx).query('SELECT kernel.release_business_day($1::uuid, $2::uuid)', [
    propertyId,
    runId,
  ]);
}

/** True while the run still holds a live freeze on that open business date (database clock). */
export async function isBusinessDayFreezeValid<DB>(
  tx: TenantTx<DB>,
  propertyId: string,
  runId: string,
  date: string,
): Promise<boolean> {
  const { rows } = await kernelConnection(tx).query<{ ok: boolean }>(
    'SELECT kernel.business_day_freeze_valid($1::uuid, $2::uuid, $3::date) AS ok',
    [propertyId, runId, date],
  );
  return rows[0]?.ok === true;
}
