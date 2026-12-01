import { isIP } from 'node:net';
import type pg from 'pg';
import { canonicalJson, GENESIS_HASH, sha256 } from '../canonical-json.js';
import { isUuid, uuidv7 } from '../ids.js';

/**
 * P7 security-event writer (kernel layer L1; module map §7.2). Records denials that happen before
 * any tenant-scoped database access in the cell-level system security log, using the dedicated
 * hos_seclog_writer role (INSERT on the log; it cannot read the log). Fields are an allowlist;
 * reasons are fixed codes; untrusted values are labelled and never looked up.
 *
 * A rejection never depends on logging: record() never throws. A failed write raises an
 * operational alert through onWriteFailure (P6).
 */
export type DenialOutcome =
  'authn_failed' | 'context_missing' | 'tenant_unknown' | 'authz_denied' | 'context_mismatch';
export type TenantStatus = 'verified_not_authorized' | 'unknown' | 'not_provided' | 'not_evaluated';

export const REASON_CODES: Readonly<Record<DenialOutcome, readonly string[]>> = {
  authn_failed: [
    'credential_missing',
    'credential_malformed',
    'token_expired',
    'token_not_yet_valid',
    'signature_invalid',
    'issuer_unknown',
    'audience_invalid',
    'realm_not_allowed',
    'principal_unknown',
    'principal_inactive',
    'session_revoked',
    'key_unknown',
  ],
  context_missing: ['route_scope_missing', 'tenant_route_parameter_missing', 'tenant_id_malformed'],
  tenant_unknown: [
    'organization_not_found',
    'property_not_found',
    'organization_inactive',
    'property_inactive',
    'webhook_endpoint_unknown',
  ],
  authz_denied: [
    'no_role_in_scope',
    'permission_missing',
    'realm_mismatch',
    'provisioning_scope_only',
    'machine_scope',
    // Security-log operations interface (closure item D).
    'security_ops_disabled',
    'security_ops_scope_missing',
    'grant_lifetime_exceeded',
    'mfa_required',
  ],
  context_mismatch: [
    'payload_tenant_mismatch',
    'payload_property_mismatch',
    'webhook_account_mismatch',
  ],
};

export interface Denial {
  readonly component: string;
  /** Route template only, never path values or a query string. */
  readonly routeTemplate: string | null;
  readonly httpMethod: string | null;
  readonly outcome: DenialOutcome;
  readonly reason: string;
  readonly requestId: string;
  /** Only when authentication succeeded. */
  readonly actor: {
    readonly id: string;
    readonly realm: 'hotel_employee' | 'guest' | 'machine';
  } | null;
  readonly tenantStatus: TenantStatus;
  /** Only when tenantStatus is verified_not_authorized (map §7.2). */
  readonly targetTenantId: string | null;
  /** The caller's claim; kept only if it is a well-formed ID; never looked up. */
  readonly claimedTenantUntrusted: string | null;
  readonly clientCorrelationUntrusted: string | null;
  readonly sourceAddress: string | null;
}

/** Reads of the log, each recorded in the log itself (map §7.2). */
export const LOG_ACCESS_REASONS = ['events_read', 'verification_read', 'rules_read'] as const;
export type LogAccessReason = (typeof LOG_ACCESS_REASONS)[number];

type RecordOutcome = DenialOutcome | 'fidelity_mode' | 'log_access';
const ALL_REASON_CODES: Readonly<Record<RecordOutcome, readonly string[]>> = {
  ...REASON_CODES,
  fidelity_mode: ['enabled', 'disabled'],
  log_access: LOG_ACCESS_REASONS,
};
/** A record of any outcome: a denial, a full-fidelity mode change or a log access. */
type LogRecord = Omit<Denial, 'outcome'> & { readonly outcome: RecordOutcome };

export interface FidelityScope {
  readonly sourceAddress?: string;
  readonly routeTemplate?: string;
  readonly claimedTenant?: string;
}

/** A durable full-fidelity rule (audit.security_fidelity_rule), shared by every writer instance. */
export interface FidelityRule {
  readonly id: string;
  readonly sourceAddress: string | null;
  readonly routeTemplate: string | null;
  readonly claimedTenant: string | null;
  readonly enabledAt: Date;
  readonly enabledUntil: Date;
}

/** Raised for an invalid full-fidelity request (scope or duration). */
export class FidelityRuleError extends Error {
  constructor(readonly code: 'scope_invalid' | 'duration_invalid' | 'rule_not_active') {
    super(code);
    this.name = 'FidelityRuleError';
  }
}

export const FIDELITY_MAX_SECONDS = 86_400;

export interface SecurityEventWriterOptions {
  readonly cellId: string;
  readonly writerInstance: string;
  /** Aggregation window for denials without a verified actor (short and fixed, map §7.2). */
  readonly aggregationWindowMs: number;
  readonly onWriteFailure: (reason: string) => void;
  /** How often each instance reloads the full-fidelity rules; bounds how late a change applies. */
  readonly fidelityRefreshMs?: number;
  readonly now?: () => Date;
}

/** IPv4-mapped IPv6 addresses compare equal to their IPv4 form. */
function normalizeAddress(address: string | null): string | null {
  if (address === null) return null;
  const lower = address.toLowerCase();
  return lower.startsWith('::ffff:') && isIP(lower.slice(7)) === 4 ? lower.slice(7) : lower;
}

interface Pending {
  readonly firstOccurrenceId: string;
  readonly template: Denial;
  count: number;
  firstSeen: Date;
  lastSeen: Date;
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

export class SecurityEventWriter {
  private readonly pending = new Map<string, Pending>();
  private readonly firstSeen = new Map<string, string>();
  private rules: readonly FidelityRule[] = [];
  private rulesTimer: NodeJS.Timeout | undefined;
  private refreshing: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly pool: pg.Pool,
    private readonly options: SecurityEventWriterOptions,
  ) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Records one denial. Never throws (a rejection never depends on logging). */
  async record(denial: Denial): Promise<void> {
    try {
      const clean = this.sanitize(denial);
      const verifiedActor = clean.actor !== null;
      const aggregatable =
        !verifiedActor &&
        (clean.outcome === 'authn_failed' ||
          clean.outcome === 'context_missing' ||
          clean.outcome === 'tenant_unknown');
      if (!aggregatable || this.inFidelityScope(clean)) {
        await this.write('individual', clean, null);
        return;
      }
      const key = canonicalJson([
        clean.outcome,
        clean.reason,
        clean.routeTemplate,
        clean.sourceAddress,
        clean.claimedTenantUntrusted,
      ]);
      const first = this.firstSeen.get(key);
      if (first === undefined) {
        const id = await this.write('individual', clean, null);
        if (id !== undefined) this.firstSeen.set(key, id);
        return;
      }
      const now = this.now();
      const existing = this.pending.get(key);
      if (existing === undefined) {
        this.pending.set(key, {
          firstOccurrenceId: first,
          template: clean,
          count: 1,
          firstSeen: now,
          lastSeen: now,
        });
        this.schedule();
      } else {
        existing.count += 1;
        existing.lastSeen = now;
      }
    } catch {
      this.options.onWriteFailure('security_event_record_failed');
    }
  }

  /** Appends one aggregate record per pending group; never updates an existing record. */
  async flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const groups = [...this.pending.values()];
    this.pending.clear();
    for (const group of groups) {
      await this.write('aggregate', group.template, {
        firstOccurrenceId: group.firstOccurrenceId,
        count: group.count,
        firstSeen: group.firstSeen,
        lastSeen: group.lastSeen,
      });
    }
  }

  /** Starts the periodic reload of the durable full-fidelity rules (idempotent). */
  startFidelityRefresh(): void {
    if (this.rulesTimer !== undefined) return;
    void this.refreshFidelityRules();
    this.rulesTimer = setInterval(
      () => void this.refreshFidelityRules(),
      this.options.fidelityRefreshMs ?? 2_000,
    );
    this.rulesTimer.unref();
  }

  /**
   * Reloads the active rules. On failure the previous rules stay (each still expires on its own
   * time) and P6 is alerted: denials are then aggregated as normal, and first occurrences are
   * still recorded individually, so no pattern goes unrecorded.
   */
  refreshFidelityRules(): Promise<void> {
    this.refreshing ??= (async () => {
      try {
        const result = await this.pool.query<{
          id: string;
          source_address: string | null;
          route_template: string | null;
          claimed_tenant_id_untrusted: string | null;
          enabled_at: Date;
          enabled_until: Date;
        }>(
          `SELECT id, host(source_address) AS source_address, route_template, claimed_tenant_id_untrusted,
                  enabled_at, enabled_until
             FROM audit.security_fidelity_rule
            WHERE disabled_at IS NULL AND enabled_until > clock_timestamp()
            ORDER BY enabled_at`,
        );
        this.rules = result.rows.map(toRule);
      } catch {
        this.options.onWriteFailure('security_fidelity_refresh_failed');
      } finally {
        this.refreshing = undefined;
      }
    })();
    return this.refreshing;
  }

  /** The active rules as this instance currently applies them. */
  activeFidelityRules(): readonly FidelityRule[] {
    const now = this.now();
    return this.rules.filter((rule) => rule.enabledUntil > now);
  }

  /**
   * Turns full-fidelity mode on for a defined scope and a limited time (map §7.2). The rule and its
   * hash-chained `mode_change` record commit in one transaction; every instance applies the rule
   * within its refresh interval. Throws if the change cannot be recorded.
   */
  async enableFidelity(
    scope: FidelityScope,
    durationSeconds: number,
    actor: NonNullable<Denial['actor']>,
    requestId: string,
  ): Promise<FidelityRule> {
    const sourceAddress = scope.sourceAddress ?? null;
    const routeTemplate = scope.routeTemplate ?? null;
    const claimedTenant = scope.claimedTenant ?? null;
    if (
      (sourceAddress === null && routeTemplate === null && claimedTenant === null) ||
      (sourceAddress !== null && isIP(sourceAddress) === 0) ||
      (routeTemplate !== null && !/^\/[A-Za-z0-9/:_.-]{0,299}$/.test(routeTemplate)) ||
      (claimedTenant !== null && !isUuid(claimedTenant))
    ) {
      throw new FidelityRuleError('scope_invalid');
    }
    if (
      !Number.isInteger(durationSeconds) ||
      durationSeconds < 60 ||
      durationSeconds > FIDELITY_MAX_SECONDS
    ) {
      throw new FidelityRuleError('duration_invalid');
    }
    const id = uuidv7();
    let rule: FidelityRule | undefined;
    await this.write(
      'mode_change',
      {
        ...this.operationRecord('fidelity_mode', 'enabled', actor, requestId),
        routeTemplate,
        claimedTenantUntrusted: claimedTenant,
        sourceAddress: normalizeAddress(sourceAddress),
      },
      null,
      {
        strict: true,
        prepare: async (client) => {
          const inserted = await client.query(
            `INSERT INTO audit.security_fidelity_rule
               (id, source_address, route_template, claimed_tenant_id_untrusted, enabled_until, enabled_by)
             VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(secs => $5), $6)
             RETURNING id, host(source_address) AS source_address, route_template, claimed_tenant_id_untrusted,
                       enabled_at, enabled_until`,
            [
              id,
              normalizeAddress(sourceAddress),
              routeTemplate,
              claimedTenant,
              durationSeconds,
              actor.id,
            ],
          );
          rule = toRule(inserted.rows[0]);
          return {};
        },
      },
    );
    await this.refreshFidelityRules();
    if (rule === undefined) throw new Error('fidelity rule not recorded');
    return rule;
  }

  /** Turns a rule off before it expires; the change is recorded in the same transaction. */
  async disableFidelity(
    ruleId: string,
    actor: NonNullable<Denial['actor']>,
    requestId: string,
  ): Promise<boolean> {
    if (!isUuid(ruleId)) return false;
    try {
      await this.write(
        'mode_change',
        this.operationRecord('fidelity_mode', 'disabled', actor, requestId),
        null,
        {
          strict: true,
          prepare: async (client) => {
            const updated = await client.query<{
              source_address: string | null;
              route_template: string | null;
              claimed_tenant_id_untrusted: string | null;
            }>(
              `UPDATE audit.security_fidelity_rule SET disabled_at = clock_timestamp(), disabled_by = $2
                WHERE id = $1 AND disabled_at IS NULL AND enabled_until > clock_timestamp()
                RETURNING host(source_address) AS source_address, route_template, claimed_tenant_id_untrusted`,
              [ruleId, actor.id],
            );
            const row = updated.rows[0];
            if (row === undefined) throw new FidelityRuleError('rule_not_active');
            return {
              routeTemplate: row.route_template,
              claimedTenantUntrusted: row.claimed_tenant_id_untrusted,
              sourceAddress: row.source_address,
            };
          },
        },
      );
    } catch (error) {
      if (error instanceof FidelityRuleError) return false;
      throw error;
    }
    await this.refreshFidelityRules();
    return true;
  }

  /**
   * Records one read of the log before its data is returned (map §7.2). Returns false when the
   * record could not be written: the caller must then refuse the read.
   */
  async recordAccess(access: {
    readonly reason: LogAccessReason;
    readonly actor: NonNullable<Denial['actor']>;
    readonly requestId: string;
    readonly routeTemplate: string | null;
    readonly httpMethod: string | null;
    readonly sourceAddress: string | null;
  }): Promise<boolean> {
    const id = await this.write(
      'individual',
      this.sanitize({
        ...this.operationRecord('log_access', access.reason, access.actor, access.requestId),
        routeTemplate: access.routeTemplate,
        httpMethod: access.httpMethod,
        sourceAddress: access.sourceAddress,
      }),
      null,
    );
    return id !== undefined;
  }

  private operationRecord(
    outcome: 'fidelity_mode' | 'log_access',
    reason: string,
    actor: NonNullable<Denial['actor']>,
    requestId: string,
  ): LogRecord {
    if (!ALL_REASON_CODES[outcome].includes(reason)) throw new Error('reason code not allowed');
    return {
      component: 'security_log',
      routeTemplate: null,
      httpMethod: null,
      outcome,
      reason,
      requestId: requestId.slice(0, 64),
      actor,
      tenantStatus: 'not_evaluated',
      targetTenantId: null,
      claimedTenantUntrusted: null,
      clientCorrelationUntrusted: null,
      sourceAddress: null,
    };
  }

  async close(): Promise<void> {
    if (this.rulesTimer !== undefined) {
      clearInterval(this.rulesTimer);
      this.rulesTimer = undefined;
    }
    await this.refreshing;
    await this.flush();
    await this.chain;
  }

  private schedule(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush().catch(() => this.options.onWriteFailure('security_event_flush_failed'));
    }, this.options.aggregationWindowMs);
    this.timer.unref();
  }

  private inFidelityScope(denial: Denial): boolean {
    const address = normalizeAddress(denial.sourceAddress);
    return this.activeFidelityRules().some(
      (rule) =>
        (rule.sourceAddress === null || normalizeAddress(rule.sourceAddress) === address) &&
        (rule.routeTemplate === null || rule.routeTemplate === denial.routeTemplate) &&
        (rule.claimedTenant === null || rule.claimedTenant === denial.claimedTenantUntrusted),
    );
  }

  private sanitize<T extends LogRecord>(denial: T): T {
    if (!ALL_REASON_CODES[denial.outcome]?.includes(denial.reason)) {
      throw new Error('reason code is not on the fixed list for this outcome');
    }
    if (denial.targetTenantId !== null && denial.tenantStatus !== 'verified_not_authorized') {
      throw new Error('a target tenant is recorded only when verified');
    }
    const correlation =
      denial.clientCorrelationUntrusted?.replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 128) ?? '';
    return {
      ...denial,
      routeTemplate:
        denial.routeTemplate === null
          ? null
          : (denial.routeTemplate.split('?')[0]?.slice(0, 300) ?? null),
      httpMethod:
        denial.httpMethod !== null && METHODS.has(denial.httpMethod) ? denial.httpMethod : null,
      requestId: denial.requestId.slice(0, 64),
      claimedTenantUntrusted: isUuid(denial.claimedTenantUntrusted)
        ? denial.claimedTenantUntrusted
        : null,
      clientCorrelationUntrusted: correlation === '' ? null : correlation,
    };
  }

  /** Writes one record in its own short transaction; serialized per writer instance. */
  private write(
    recordType: 'individual' | 'aggregate' | 'mode_change',
    base: LogRecord,
    aggregate: { firstOccurrenceId: string; count: number; firstSeen: Date; lastSeen: Date } | null,
    options: {
      /** Rethrow instead of swallowing (operations whose effect must not happen unrecorded). */
      readonly strict?: boolean;
      /** Runs first in the same transaction; may complete the record from what it changed. */
      readonly prepare?: (client: pg.PoolClient) => Promise<Partial<LogRecord>>;
    } = {},
  ): Promise<string | undefined> {
    const run = async (): Promise<string | undefined> => {
      const client = await this.pool.connect();
      let broken: Error | undefined;
      const onError = (error: Error) => {
        broken = error;
      };
      client.on('error', onError);
      try {
        await client.query('BEGIN');
        const denial: LogRecord =
          options.prepare === undefined ? base : { ...base, ...(await options.prepare(client)) };
        await client.query(
          `INSERT INTO audit.security_chain_head (chain_id, id, last_sequence, last_hash, updated_at)
           VALUES ('cell', $1, 0, $2, now()) ON CONFLICT (chain_id) DO NOTHING`,
          [uuidv7(), GENESIS_HASH],
        );
        const head = await client.query<{ last_sequence: number; last_hash: Buffer }>(
          "SELECT last_sequence, last_hash FROM audit.security_chain_head WHERE chain_id = 'cell' FOR UPDATE",
        );
        const previous = head.rows[0];
        if (previous === undefined) throw new Error('security chain head missing');
        const record = securityHashInput({
          id: uuidv7(),
          sequence: Number(previous.last_sequence) + 1,
          recorded_at: this.now().toISOString(),
          cell_id: this.options.cellId,
          component: denial.component,
          route_template: denial.routeTemplate,
          http_method: denial.httpMethod,
          record_type: recordType,
          outcome: denial.outcome,
          reason: denial.reason,
          request_id: denial.requestId,
          actor_id: denial.actor?.id ?? null,
          actor_realm: denial.actor?.realm ?? null,
          tenant_status: denial.tenantStatus,
          target_tenant_id: denial.targetTenantId,
          claimed_tenant_id_untrusted: denial.claimedTenantUntrusted,
          client_correlation_untrusted: denial.clientCorrelationUntrusted,
          source_address: denial.sourceAddress,
          first_occurrence_id: aggregate?.firstOccurrenceId ?? null,
          aggregate_count: aggregate?.count ?? null,
          first_seen_at: aggregate?.firstSeen.toISOString() ?? null,
          last_seen_at: aggregate?.lastSeen.toISOString() ?? null,
          writer_instance: this.options.writerInstance,
        });
        const hash = sha256(previous.last_hash, canonicalJson(record));
        await client.query(
          `INSERT INTO audit.security_event (id, sequence, recorded_at, cell_id, component, route_template, http_method,
             record_type, outcome, reason, request_id, actor_id, actor_realm, tenant_status, target_tenant_id,
             claimed_tenant_id_untrusted, client_correlation_untrusted, source_address, first_occurrence_id, aggregate_count,
             first_seen_at, last_seen_at, writer_instance, previous_hash, record_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)`,
          [
            record.id,
            record.sequence,
            record.recorded_at,
            record.cell_id,
            record.component,
            record.route_template,
            record.http_method,
            record.record_type,
            record.outcome,
            record.reason,
            record.request_id,
            record.actor_id,
            record.actor_realm,
            record.tenant_status,
            record.target_tenant_id,
            record.claimed_tenant_id_untrusted,
            record.client_correlation_untrusted,
            record.source_address,
            record.first_occurrence_id,
            record.aggregate_count,
            record.first_seen_at,
            record.last_seen_at,
            record.writer_instance,
            previous.last_hash,
            hash,
          ],
        );
        await client.query(
          "UPDATE audit.security_chain_head SET last_sequence = $1, last_hash = $2, updated_at = now() WHERE chain_id = 'cell'",
          [record.sequence, hash],
        );
        await client.query('COMMIT');
        return record.id;
      } catch (error) {
        await client.query('ROLLBACK').catch((rollbackError: unknown) => {
          broken = rollbackError instanceof Error ? rollbackError : new Error('rollback failed');
        });
        if (!(error instanceof FidelityRuleError)) {
          this.options.onWriteFailure('security_event_write_failed');
        }
        if (options.strict === true) throw error;
        return undefined;
      } finally {
        client.off('error', onError);
        client.release(broken);
      }
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => undefined);
    return result;
  }
}

export interface SecurityHashInput {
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
  readonly first_occurrence_id: string | null;
  readonly aggregate_count: number | null;
  readonly first_seen_at: string | null;
  readonly last_seen_at: string | null;
  readonly writer_instance: string;
}

export function securityHashInput(record: SecurityHashInput): SecurityHashInput {
  return record;
}

/** Verifies the cell security chain (scheduled integrity check, map §7.2). Run by hos_monitor. */
export async function verifySecurityChain(
  client: pg.ClientBase,
  batchSize = 1000,
): Promise<{ records: number; valid: boolean }> {
  let previous: Buffer = GENESIS_HASH;
  let expected = 1;
  for (;;) {
    const rows = await client.query<
      Record<string, unknown> & { sequence: number; previous_hash: Buffer; record_hash: Buffer }
    >(
      `SELECT id, sequence, recorded_at, cell_id, component, route_template, http_method, record_type, outcome, reason,
              request_id, actor_id, actor_realm, tenant_status, target_tenant_id, claimed_tenant_id_untrusted,
              client_correlation_untrusted, host(source_address) AS source_address, first_occurrence_id, aggregate_count,
              first_seen_at, last_seen_at, writer_instance, previous_hash, record_hash
         FROM audit.security_event WHERE sequence >= $1 ORDER BY sequence LIMIT $2`,
      [expected, batchSize],
    );
    if (rows.rows.length === 0) break;
    for (const row of rows.rows) {
      const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : null);
      const input: SecurityHashInput = {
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
        first_occurrence_id: row.first_occurrence_id as string | null,
        aggregate_count: row.aggregate_count as number | null,
        first_seen_at: iso(row.first_seen_at),
        last_seen_at: iso(row.last_seen_at),
        writer_instance: row.writer_instance as string,
      };
      if (
        Number(row.sequence) !== expected ||
        !row.previous_hash.equals(previous) ||
        !sha256(previous, canonicalJson(input)).equals(row.record_hash)
      ) {
        return { records: expected - 1, valid: false };
      }
      previous = row.record_hash;
      expected += 1;
    }
  }
  return { records: expected - 1, valid: true };
}

function toRule(row: unknown): FidelityRule {
  const r = row as {
    id: string;
    source_address: string | null;
    route_template: string | null;
    claimed_tenant_id_untrusted: string | null;
    enabled_at: Date;
    enabled_until: Date;
  };
  return {
    id: r.id,
    sourceAddress: r.source_address,
    routeTemplate: r.route_template,
    claimedTenant: r.claimed_tenant_id_untrusted,
    enabledAt: r.enabled_at,
    enabledUntil: r.enabled_until,
  };
}
