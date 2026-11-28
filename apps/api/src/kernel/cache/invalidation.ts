import pg from 'pg';
import { kernelConnection, type TenantTx } from '../database/tenant-transaction.js';
import { uuidv7 } from '../ids.js';
import { errorFields, type Logger } from '../observability/logger.js';
import type { MetricsRegistry } from '../observability/metrics.js';

/**
 * Cross-instance cache invalidation (tenancy specification CX-19; Phase 1 closure item C).
 *
 * Writer: recordInvalidation() inserts a feed row in the SAME transaction as the change, so the
 * invalidation is durable exactly when the change commits (kernel writer, B-07 exception).
 *
 * Reader: every API and worker instance runs one InvalidationListener on a dedicated connection as
 * hos_invalidation_reader. NOTIFY wakes it on commit; it also polls on an interval. Each poll re-reads
 * an overlap window, so rows whose transactions committed late are still seen; rows are deduplicated
 * by sequence, and applying an invalidation twice or out of order is harmless (it only drops cache
 * entries). If the feed cannot be read for longer than staleAfterMs, cacheUsable() turns false and
 * callers bypass their caches (bounded fallback); on recovery every cache is cleared before reuse.
 */
export type InvalidationCache = 'iam_grants' | 'configuration';
export const ALL_KEYS = '*';

export async function recordInvalidation<DB>(
  tx: TenantTx<DB>,
  cache: InvalidationCache,
  key: string,
): Promise<void> {
  await kernelConnection(tx).query(
    'INSERT INTO eventing.cache_invalidation (id, organization_id, cache, cache_key) VALUES ($1, $2, $3, $4)',
    [uuidv7(), tx.context.tenant.organizationId, cache, key],
  );
}

export interface InvalidationHandler {
  /** Drop the entries for one key ('*' = every entry of the organization). */
  invalidate(organizationId: string, key: string): void;
  /** Drop everything (after the feed was unavailable). */
  clear(): void;
}

export interface InvalidationListenerOptions {
  readonly connectionString: string;
  readonly pollIntervalMs: number;
  /** Re-read window: must exceed the longest transaction (statement timeout) plus clock skew. */
  readonly overlapMs: number;
  /** Maximum feed staleness before caches are bypassed. */
  readonly staleAfterMs: number;
  readonly logger: Logger;
  readonly metrics: MetricsRegistry;
  readonly now?: () => number;
}

interface FeedRow {
  sequence: string;
  organization_id: string;
  cache: InvalidationCache;
  cache_key: string;
  created_at: Date;
}

export class InvalidationListener {
  private readonly handlers = new Map<InvalidationCache, InvalidationHandler[]>();
  private readonly seen = new Map<string, number>();
  private client: pg.Client | undefined;
  private watermark = 0;
  private lastSuccess = 0;
  private stale = true;
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private pending = false;
  private stopped = false;

  constructor(private readonly options: InvalidationListenerOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  register(cache: InvalidationCache, handler: InvalidationHandler): void {
    this.handlers.set(cache, [...(this.handlers.get(cache) ?? []), handler]);
  }

  /** True while the feed is fresh: caches may serve entries. */
  cacheUsable(): boolean {
    return !this.stale && this.now() - this.lastSuccess <= this.options.staleAfterMs;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.poll();
    this.timer = setInterval(() => void this.poll(), this.options.pollIntervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) clearInterval(this.timer);
    await this.polling?.catch(() => undefined);
    await this.disconnect();
  }

  /** One poll; concurrent triggers coalesce into one follow-up poll. */
  poll(): Promise<void> {
    if (this.polling !== undefined) {
      this.pending = true;
      return this.polling;
    }
    this.polling = this.pollOnce().finally(() => {
      this.polling = undefined;
      if (this.pending && !this.stopped) {
        this.pending = false;
        void this.poll();
      }
    });
    return this.polling;
  }

  private async connect(): Promise<pg.Client> {
    if (this.client !== undefined) return this.client;
    const client = new pg.Client({
      connectionString: this.options.connectionString,
      application_name: 'hos-invalidation',
      keepAlive: true,
    });
    client.on('error', () => {
      void this.disconnect();
    });
    client.on('notification', () => void this.poll());
    await client.connect();
    await client.query('LISTEN hos_cache_invalidation');
    if (this.watermark === 0) {
      const start = await client.query<{ t: Date }>('SELECT clock_timestamp() AS t');
      this.watermark = (start.rows[0]?.t ?? new Date()).getTime();
    }
    this.client = client;
    return client;
  }

  private async disconnect(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (client !== undefined) await client.end().catch(() => undefined);
  }

  private async pollOnce(): Promise<void> {
    if (this.stopped) return;
    try {
      const client = await this.connect();
      for (;;) {
        const since = new Date(this.watermark - this.options.overlapMs);
        const result = await client.query<FeedRow>(
          `SELECT sequence::text AS sequence, organization_id, cache, cache_key, created_at
             FROM eventing.cache_invalidation WHERE created_at > $1 ORDER BY created_at, sequence LIMIT 5000`,
          [since],
        );
        for (const row of result.rows) this.apply(row);
        if (result.rows.length < 5000) break;
      }
      if (this.stale) {
        // Recovery: entries cached before or during the outage may be stale; start empty.
        for (const list of this.handlers.values()) for (const handler of list) handler.clear();
        this.stale = false;
      }
      this.lastSuccess = this.now();
      this.prune();
    } catch (error) {
      this.stale = true;
      this.options.metrics.increment('hos_cache_invalidation_feed_failures_total', {});
      this.options.logger.warn('cache_invalidation_feed_failed', errorFields(error));
      await this.disconnect();
    }
  }

  private apply(row: FeedRow): void {
    const created = row.created_at.getTime();
    if (created > this.watermark) this.watermark = created;
    if (this.seen.has(row.sequence)) return;
    this.seen.set(row.sequence, created);
    for (const handler of this.handlers.get(row.cache) ?? [])
      handler.invalidate(row.organization_id, row.cache_key);
    this.options.metrics.increment('hos_cache_invalidations_applied_total', { cache: row.cache });
  }

  private prune(): void {
    const horizon = this.watermark - 2 * this.options.overlapMs;
    for (const [sequence, created] of this.seen) if (created < horizon) this.seen.delete(sequence);
  }
}

/** Deletes feed rows older than the retention window (relay role; run by the worker). */
export async function purgeInvalidationFeed(
  relayPool: pg.Pool,
  olderThanMs: number,
): Promise<number> {
  const result = await relayPool.query(
    "DELETE FROM eventing.cache_invalidation WHERE created_at < clock_timestamp() - ($1 || ' milliseconds')::interval",
    [String(olderThanMs)],
  );
  return result.rowCount ?? 0;
}
