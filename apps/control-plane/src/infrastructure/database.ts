import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

/**
 * Control Plane database access (its own PostgreSQL database, map §1.2). The only place that uses
 * the driver; services receive a `Queryable` inside a transaction.
 */
export type Queryable = Pick<pg.PoolClient, 'query'>;

export function createPool(connectionString: string, applicationName: string): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    application_name: applicationName,
  });
  pool.on('error', () => undefined); // idle client errors: the pool replaces the client
  return pool;
}

export async function transaction<T>(
  pool: pg.Pool,
  work: (client: Queryable) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((e: unknown) => {
      broken = e instanceof Error ? e : new Error('rollback failed');
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

export interface AuditEntry {
  readonly actor: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly correlationId: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Canonical JSON: sorted keys, so the hash does not depend on property order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/**
 * Appends one hash-chained audit record in the caller's transaction (the head row is locked, so
 * the chain stays linear). Records are append-only (database trigger).
 */
export async function appendAudit(client: Queryable, entry: AuditEntry): Promise<void> {
  const head = await client.query<{ last_sequence: string; last_hash: Buffer }>(
    'SELECT last_sequence, last_hash FROM cp.audit_head WHERE id = 1 FOR UPDATE',
  );
  const previous = head.rows[0];
  if (previous === undefined) throw new Error('Control Plane audit head missing');
  const record = {
    id: randomUUID(),
    sequence: Number(previous.last_sequence) + 1,
    recorded_at: new Date().toISOString(),
    actor_subject: entry.actor,
    action: entry.action,
    entity_type: entry.entityType,
    entity_id: entry.entityId,
    correlation_id: entry.correlationId,
    payload: entry.payload,
  };
  const hash = createHash('sha256')
    .update(previous.last_hash)
    .update(canonicalJson(record))
    .digest();
  await client.query(
    `INSERT INTO cp.audit_record (sequence, id, recorded_at, actor_subject, action, entity_type, entity_id,
       correlation_id, payload, previous_hash, record_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      record.sequence,
      record.id,
      record.recorded_at,
      record.actor_subject,
      record.action,
      record.entity_type,
      record.entity_id,
      record.correlation_id,
      JSON.stringify(record.payload),
      previous.last_hash,
      hash,
    ],
  );
  await client.query('UPDATE cp.audit_head SET last_sequence = $1, last_hash = $2 WHERE id = 1', [
    record.sequence,
    hash,
  ]);
}

/** Verifies the whole audit chain (read-only). */
export async function verifyAuditChain(
  client: Queryable,
): Promise<{ valid: boolean; records: number }> {
  const rows = await client.query<{
    sequence: string;
    id: string;
    recorded_at: Date;
    actor_subject: string;
    action: string;
    entity_type: string;
    entity_id: string;
    correlation_id: string;
    payload: Record<string, unknown>;
    previous_hash: Buffer;
    record_hash: Buffer;
  }>('SELECT * FROM cp.audit_record ORDER BY sequence');
  let previous: Buffer = Buffer.alloc(32);
  for (const [index, row] of rows.rows.entries()) {
    const record = {
      id: row.id,
      sequence: Number(row.sequence),
      recorded_at: row.recorded_at.toISOString(),
      actor_subject: row.actor_subject,
      action: row.action,
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      correlation_id: row.correlation_id,
      payload: row.payload,
    };
    const hash = createHash('sha256').update(previous).update(canonicalJson(record)).digest();
    if (
      record.sequence !== index + 1 ||
      !row.previous_hash.equals(previous) ||
      !hash.equals(row.record_hash)
    ) {
      return { valid: false, records: index };
    }
    previous = row.record_hash;
  }
  return { valid: true, records: rows.rows.length };
}

export const MIGRATIONS_DIRECTORY = fileURLToPath(new URL('../../db/migrations/', import.meta.url));

/** Applies pending forward-only migrations, each in its own transaction, as the schema owner. */
export async function migrate(
  connectionString: string,
  directory = MIGRATIONS_DIRECTORY,
): Promise<string[]> {
  const client = new pg.Client({ connectionString, application_name: 'hos-cp-migrate' });
  await client.connect();
  const applied: string[] = [];
  try {
    await client.query(
      'CREATE TABLE IF NOT EXISTS public.cp_schema_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    await client.query("SELECT pg_advisory_lock(hashtext('hos_cp_migrate'))");
    const done = new Set(
      (
        await client.query<{ name: string }>('SELECT name FROM public.cp_schema_migration')
      ).rows.map((r) => r.name),
    );
    for (const file of readdirSync(directory)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      if (done.has(file)) continue;
      await client.query('BEGIN');
      try {
        await client.query(readFileSync(`${directory}${file}`, 'utf8'));
        await client.query('INSERT INTO public.cp_schema_migration (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    return applied;
  } finally {
    await client
      .query("SELECT pg_advisory_unlock(hashtext('hos_cp_migrate'))")
      .catch(() => undefined);
    await client.end();
  }
}
