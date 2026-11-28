import type pg from 'pg';
import { verifySecurityChain } from './security-event-writer.js';

/**
 * Security-log reader (closure item D; module map §7.2). Uses the dedicated hos_seclog_reader role:
 * SELECT on the log, the chain head and the full-fidelity rules; no INSERT, UPDATE or DELETE, so
 * reading can never change a record. Every query runs in a READ ONLY transaction.
 *
 * Redaction: source addresses are returned as their network (IPv4 /24, IPv6 /48) and the
 * untrusted client correlation value is withheld, unless the caller holds the unredacted scope.
 * Callers record each read in the log before returning data (SecurityEventWriter.recordAccess).
 */
export interface SecurityEventQuery {
  /** Keyset cursor: return records with a sequence greater than this. */
  readonly afterSequence: number;
  readonly limit: number;
  readonly outcome?: string;
  readonly reason?: string;
  readonly recordedFrom?: Date;
  readonly recordedTo?: Date;
}

export interface SecurityEventView {
  readonly id: string;
  readonly sequence: number;
  readonly recorded_at: string;
  readonly cell_id: string;
  readonly component: string;
  readonly route_template: string | null;
  readonly http_method: string | null;
  readonly record_type: string;
  readonly outcome: string;
  readonly reason: string;
  readonly request_id: string | null;
  readonly actor_id: string | null;
  readonly actor_realm: string | null;
  readonly tenant_status: string;
  readonly target_tenant_id: string | null;
  readonly claimed_tenant_id_untrusted: string | null;
  readonly client_correlation_untrusted: string | null;
  readonly source_address: string | null;
  readonly source_address_redacted: boolean;
  readonly first_occurrence_id: string | null;
  readonly aggregate_count: number | null;
  readonly first_seen_at: string | null;
  readonly last_seen_at: string | null;
  readonly writer_instance: string;
  readonly record_hash: string;
}

export const SECURITY_EVENT_PAGE_MAX = 500;

/** IPv4 addresses (including IPv4-mapped IPv6) as their /24, other IPv6 as their /48. */
const MASKED_ADDRESS = `CASE WHEN source_address IS NULL THEN NULL
  WHEN family(source_address) = 4 THEN network(set_masklen(source_address, 24))::text
  WHEN host(source_address) LIKE '::ffff:%.%' THEN network(set_masklen(substr(host(source_address), 8)::inet, 24))::text
  ELSE network(set_masklen(source_address, 48))::text END`;

export class SecurityLogReader {
  constructor(private readonly pool: pg.Pool) {}

  async events(
    query: SecurityEventQuery,
    unredacted: boolean,
  ): Promise<{ items: SecurityEventView[]; nextAfterSequence: number | null }> {
    const limit = Math.min(Math.max(Math.trunc(query.limit), 1), SECURITY_EVENT_PAGE_MAX);
    const conditions = ['sequence > $1'];
    const values: unknown[] = [Math.max(Math.trunc(query.afterSequence), 0)];
    const add = (sql: string, value: unknown) => {
      values.push(value);
      conditions.push(sql.replace('?', `$${values.length}`));
    };
    if (query.outcome !== undefined) add('outcome = ?', query.outcome);
    if (query.reason !== undefined) add('reason = ?', query.reason);
    if (query.recordedFrom !== undefined) add('recorded_at >= ?', query.recordedFrom);
    if (query.recordedTo !== undefined) add('recorded_at < ?', query.recordedTo);
    values.push(limit + 1);
    const address = unredacted ? 'host(source_address)' : MASKED_ADDRESS;
    const rows = await this.readOnly((client) =>
      client.query<Record<string, unknown>>(
        `SELECT id, sequence, recorded_at, cell_id, component, route_template, http_method, record_type, outcome,
                reason, request_id, actor_id, actor_realm, tenant_status, target_tenant_id,
                claimed_tenant_id_untrusted, ${unredacted ? 'client_correlation_untrusted' : 'NULL::text'} AS client_correlation_untrusted,
                ${address} AS source_address, first_occurrence_id, aggregate_count, first_seen_at,
                last_seen_at, writer_instance, encode(record_hash, 'hex') AS record_hash
           FROM audit.security_event
          WHERE ${conditions.join(' AND ')}
          ORDER BY sequence
          LIMIT $${values.length}`,
        values,
      ),
    );
    const page = rows.rows.slice(0, limit);
    const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : null);
    const items = page.map((row): SecurityEventView => ({
      id: row.id as string,
      sequence: Number(row.sequence),
      recorded_at: iso(row.recorded_at) ?? '',
      cell_id: row.cell_id as string,
      component: row.component as string,
      route_template: row.route_template as string | null,
      http_method: row.http_method as string | null,
      record_type: row.record_type as string,
      outcome: row.outcome as string,
      reason: row.reason as string,
      request_id: row.request_id as string | null,
      actor_id: row.actor_id as string | null,
      actor_realm: row.actor_realm as string | null,
      tenant_status: row.tenant_status as string,
      target_tenant_id: row.target_tenant_id as string | null,
      claimed_tenant_id_untrusted: row.claimed_tenant_id_untrusted as string | null,
      client_correlation_untrusted: row.client_correlation_untrusted as string | null,
      source_address: row.source_address as string | null,
      source_address_redacted: !unredacted && row.source_address !== null,
      first_occurrence_id: row.first_occurrence_id as string | null,
      aggregate_count: row.aggregate_count === null ? null : Number(row.aggregate_count),
      first_seen_at: iso(row.first_seen_at),
      last_seen_at: iso(row.last_seen_at),
      writer_instance: row.writer_instance as string,
      record_hash: row.record_hash as string,
    }));
    const last = items.at(-1);
    return {
      items,
      nextAfterSequence: rows.rows.length > limit && last !== undefined ? last.sequence : null,
    };
  }

  /** Verifies the whole hash chain, in batches, and reports the chain head. */
  async verify(): Promise<{ valid: boolean; records: number; head_sequence: number }> {
    return this.readOnly(async (client) => {
      const result = await verifySecurityChain(client);
      const head = await client.query<{ last_sequence: string }>(
        "SELECT last_sequence FROM audit.security_chain_head WHERE chain_id = 'cell'",
      );
      return {
        valid: result.valid,
        records: result.records,
        head_sequence: Number(head.rows[0]?.last_sequence ?? 0),
      };
    });
  }

  /** Active and recent full-fidelity rules (newest first, bounded). */
  async fidelityRules(unredacted: boolean): Promise<Record<string, unknown>[]> {
    const rows = await this.readOnly((client) =>
      client.query<Record<string, unknown>>(
        `SELECT id, ${unredacted ? 'host(source_address)' : MASKED_ADDRESS} AS source_address,
                route_template, claimed_tenant_id_untrusted,
                enabled_at, enabled_until, enabled_by, disabled_at, disabled_by,
                (disabled_at IS NULL AND enabled_until > clock_timestamp()) AS active
           FROM audit.security_fidelity_rule
          ORDER BY enabled_at DESC
          LIMIT 200`,
      ),
    );
    return rows.rows;
  }

  private async readOnly<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN READ ONLY');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError: unknown) => {
        broken = rollbackError instanceof Error ? rollbackError : new Error('rollback failed');
      });
      throw error;
    } finally {
      client.release(broken);
    }
  }
}
