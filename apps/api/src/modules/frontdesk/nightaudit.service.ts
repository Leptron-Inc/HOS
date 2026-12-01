import { createHash } from 'node:crypto';
import {
  appendAudit,
  currentContext,
  freezeBusinessDay,
  isBusinessDayFreezeValid,
  isUniqueViolation,
  lockPostingExclusive,
  releaseBusinessDay,
  NotFoundError,
  publishEvent,
  StateConflictError,
  uuidv7,
  ValidationError,
  type IdempotencyStore,
  type IdempotentRequest,
  type Selectable,
  type TenantDatabase,
  type TenantTx,
  type WriteResult,
} from '../../kernel/public.js';
import type { FolioService } from '../folio/public/index.js';
import { requirePermission } from '../iam/public/authorizer.js';
import type { PaymentService } from '../payment/public/index.js';
import type {
  BusinessCalendar,
  ReservationService,
  ReservationView,
} from '../reservation/public/index.js';
import type { FrontDeskService } from './frontdesk.service.js';
import { FRONTDESK_MANIFEST, type FrontDeskTables } from './frontdesk.manifest.js';
import { canonical, fromScaled, isZero, toScaled } from './money.js';
import {
  BusinessDayClosed,
  type AuditException,
  type BusinessDayView,
  type DayCloseResult,
  type ExceptionRecord,
  type NightAuditStatus,
  type Reconciliation,
  type RunView,
  type SnapshotView,
  type StayRow,
} from './public/contracts.js';

type Tx = TenantTx<FrontDeskTables>;
type DayRow = Selectable<FrontDeskTables['app.fd_business_day']>;
type RunRow = Selectable<FrontDeskTables['app.fd_night_audit_run']>;

/** The open business date is read on almost every request; other instances see a change within this time. */
const CACHE_MS = 3000;
/** A running audit that has not reported progress for this long is interrupted and may be taken over. */
export const STALE_RUN_MS = 120_000;
/** How long the day stays frozen without progress (database time); each step extends it. */
const FREEZE_SECONDS = 60;
/** How long the audit waits for in-flight postings to finish when it freezes or closes the day. */
const QUIESCE_MS = 10_000;

const addDays = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The first instant of a calendar date in a time zone (used once, for a property's first business day). */
export function startOfDay(date: string, zone: string): Date {
  const want = Date.parse(`${date}T00:00:00Z`);
  let guess = want;
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  for (let i = 0; i < 3; i += 1) {
    const p = Object.fromEntries(
      format.formatToParts(new Date(guess)).map((part) => [part.type, part.value]),
    );
    const shown = Date.UTC(
      Number(p.year),
      Number(p.month) - 1,
      Number(p.day),
      Number(p.hour),
      Number(p.minute),
      Number(p.second),
    );
    guess += want - shown;
  }
  return new Date(guess);
}

type Posting = { currency: string; kind: string; amount: string };
type Received = { currency: string; captured: string; refunded: string };
type Balance = { currency: string; amount: string };

/**
 * Reconciles one business date: the folio postings of that date against M5's own records of what was
 * received and refunded, per currency. Pure: the same inputs always give the same figures (this is what
 * the snapshot stores and what a later check recomputes).
 */
export function buildReconciliation(
  date: string,
  basis: 'live' | 'snapshot',
  postingsIn: readonly Posting[],
  receivedIn: readonly Received[],
  balances: readonly Balance[],
): Reconciliation {
  const postings = [...postingsIn].sort((a, b) =>
    `${a.currency}|${a.kind}`.localeCompare(`${b.currency}|${b.kind}`),
  );
  const payments = [...receivedIn].sort((a, b) => a.currency.localeCompare(b.currency));
  const currencies = [
    ...new Set([...postings.map((p) => p.currency), ...payments.map((p) => p.currency)]),
  ].sort();
  const sum = (currency: string, kinds: readonly string[]): bigint =>
    postings
      .filter((p) => p.currency === currency && kinds.includes(p.kind))
      .reduce((n, p) => n + toScaled(p.amount), 0n);
  const lines = currencies.map((currency) => {
    const room = sum(currency, ['room_charge']);
    const other = sum(currency, ['charge']);
    const allowances = sum(currency, ['allowance']);
    const adjustments = sum(currency, ['reversal', 'transfer_out', 'transfer_in']);
    return {
      currency,
      room_revenue: fromScaled(room),
      other_charges: fromScaled(other),
      allowances: fromScaled(allowances),
      adjustments: fromScaled(adjustments),
      net_revenue: fromScaled(room + other + allowances + adjustments),
      payments_posted: fromScaled(-sum(currency, ['payment'])),
      refunds_posted: fromScaled(sum(currency, ['refund'])),
    };
  });
  const discrepancies: Reconciliation['discrepancies'][number][] = [];
  for (const currency of currencies) {
    const received = payments.find((p) => p.currency === currency);
    const capturedM5 = toScaled(received?.captured ?? '0');
    const refundedM5 = toScaled(received?.refunded ?? '0');
    const postedPayments = -sum(currency, ['payment']);
    const postedRefunds = sum(currency, ['refund']);
    if (capturedM5 !== postedPayments)
      discrepancies.push({
        code: 'payment_postings_mismatch',
        currency,
        expected: fromScaled(capturedM5),
        actual: fromScaled(postedPayments),
        detail:
          'Payments captured (M5) differ from the payment postings on the folios for this date. Postings follow captures asynchronously: wait for them to finish, then check again.',
      });
    if (refundedM5 !== postedRefunds)
      discrepancies.push({
        code: 'refund_postings_mismatch',
        currency,
        expected: fromScaled(refundedM5),
        actual: fromScaled(postedRefunds),
        detail:
          'Refunds that succeeded (M5) differ from the refund postings on the folios for this date.',
      });
  }
  const owed = new Map<string, { total: bigint; folios: number }>();
  for (const b of balances) {
    const entry = owed.get(b.currency) ?? { total: 0n, folios: 0 };
    entry.total += toScaled(b.amount);
    if (!isZero(b.amount)) entry.folios += 1;
    owed.set(b.currency, entry);
  }
  return {
    business_date: date,
    basis,
    currencies: lines,
    postings,
    payments_received: payments,
    outstanding_balances: [...owed.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, v]) => ({ currency, amount: fromScaled(v.total), folios: v.folios })),
    discrepancies,
    taxes: {
      status: 'not_available',
      note: 'Tax calculation (F6) is not built; revenue shown is before tax.',
    },
    outlet_revenue: {
      status: 'not_integrated',
      note: 'No outlet or POS module is integrated yet; nothing is shown rather than invented.',
    },
  };
}

interface Inspection {
  readonly open: DayRow | null;
  readonly businessDate: string;
  readonly calendarDate: string;
  readonly zone: string;
  readonly windowStart: Date;
  readonly pending: readonly StayRow[];
  readonly inHouse: readonly StayRow[];
  readonly dueOut: readonly StayRow[];
  readonly arrivals: readonly ReservationView[];
  readonly departures: readonly ReservationView[];
  readonly exceptions: readonly AuditException[];
  readonly reconciliation: Reconciliation;
  readonly occupiedRooms: number;
  /** Room nights due by the business date that had no charge when the property was inspected. */
  readonly unpostedNights: number;
}

interface CloseInput {
  readonly businessDate: string;
  readonly markNoShows: boolean;
  readonly overrides: readonly { code: string; reason: string }[];
}

interface AppliedOverride {
  readonly code: string;
  readonly reason: string;
  readonly by: string;
}

const label = (r: StayRow): string =>
  `${r.confirmation_code}${r.guest === null ? '' : ` · ${r.guest.display_name}`}`;
const reservationRecords = (rows: readonly StayRow[]): ExceptionRecord[] =>
  rows.slice(0, 50).map((r) => ({ type: 'reservation', id: r.reservation_id, label: label(r) }));

const runView = (r: RunRow): RunView => ({
  id: r.id,
  business_date: r.business_date,
  attempt: r.attempt,
  status: r.status,
  started_at: r.started_at.toISOString(),
  started_by: r.started_by,
  finished_at: r.finished_at === null ? null : r.finished_at.toISOString(),
  mark_no_shows: r.mark_no_shows,
  exceptions: (r.exceptions ?? []) as RunView['exceptions'],
  overrides: (r.overrides ?? []) as RunView['overrides'],
  steps: (r.steps ?? {}) as Record<string, unknown>,
  error_code: r.error_code,
  error_detail: r.error_detail,
  next_business_date: r.next_business_date,
});

const view = (r: DayRow): BusinessDayView => ({
  business_date: r.business_date,
  status: r.status,
  opened_at: r.opened_at.toISOString(),
  closed_at: r.closed_at === null ? null : r.closed_at.toISOString(),
  time_zone: r.time_zone,
  summary: (r.summary ?? null) as Record<string, unknown> | null,
});

const checksumOf = (figures: unknown): string =>
  createHash('sha256').update(canonical(figures)).digest('hex');

/**
 * Night audit and the business day (O1; TQ-04, founder decision 2026-12-01: option B). A property trades on
 * a business date the hotel advances itself by closing the day. The date may lag the calendar date (a late
 * audit) and is never advanced by the clock; a property with no business-day record yet trades on its
 * calendar date until its first close. This service is the single authority for that date: it is also the
 * business calendar B2 reads (given to B2 at wiring time), so reservations, folios, payments and reports
 * all use one date, and F1 asks B2 where a posting date stands against it.
 *
 * A close is a recorded run: validation, no-show processing, room-night posting, the figures, and then ONE
 * transaction that writes the snapshot, closes the day, opens the next, completes the run and audits it.
 * Every step before that transaction is idempotent, so a failed or interrupted run is simply retried; the
 * date moves only when that transaction commits.
 */
export class NightAuditService implements BusinessCalendar {
  private readonly cache = new Map<string, { value: string | null; expires: number }>();

  constructor(
    private readonly db: TenantDatabase,
    private readonly idempotency: IdempotencyStore,
    private readonly reservations: ReservationService,
    private readonly folios: FolioService,
    private readonly payments: PaymentService,
    private readonly frontDesk: FrontDeskService,
  ) {}

  // ---------------------------------------------------------------- the calendar (read by B2)

  async currentDate(propertyId: string): Promise<string | null> {
    const key = `${currentContext().tenant.organizationId}:${propertyId}`;
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expires > Date.now()) return cached.value;
    const open = await this.openDay(propertyId);
    const value = open?.business_date ?? null;
    this.cache.set(key, { value, expires: Date.now() + CACHE_MS });
    return value;
  }

  async dateAt(propertyId: string, instant: Date): Promise<string | null> {
    const row = await this.tx(async (tx) =>
      tx.db
        .selectFrom('app.fd_business_day')
        .select(['business_date', 'opened_at', 'closed_at'])
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('opened_at', '<=', instant)
        .orderBy('opened_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
    );
    if (row === undefined) return null;
    return row.closed_at === null || instant < row.closed_at ? row.business_date : null;
  }

  async days(
    propertyId: string,
    from: Date,
    to: Date,
  ): Promise<{ date: string; from: Date; to: Date | null }[]> {
    const rows = await this.tx(async (tx) =>
      tx.db
        .selectFrom('app.fd_business_day')
        .select(['business_date', 'opened_at', 'closed_at'])
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('opened_at', '<=', to)
        .where((eb) => eb.or([eb('closed_at', 'is', null), eb('closed_at', '>', from)]))
        .orderBy('opened_at')
        .limit(1000)
        .execute(),
    );
    return rows.map((r) => ({ date: r.business_date, from: r.opened_at, to: r.closed_at }));
  }

  // ---------------------------------------------------------------- status, history, runs, snapshots

  /** The business date, how it relates to the calendar, the pre-audit findings and the live reconciliation. */
  async status(propertyId: string): Promise<NightAuditStatus> {
    requirePermission('frontdesk:night_audit:read', { propertyId });
    requirePermission('reservation:read', { propertyId });
    requirePermission('folio:read', { propertyId });
    const i = await this.inspect(propertyId);
    const lastRun = await this.latestRun(propertyId);
    const blockers = i.exceptions.filter((e) => e.severity === 'blocker').map((e) => e.code);
    const running =
      lastRun !== null &&
      lastRun.status === 'running' &&
      lastRun.heartbeat_at.getTime() > Date.now() - STALE_RUN_MS;
    const auditState: NightAuditStatus['audit_state'] = running
      ? 'running'
      : i.businessDate > i.calendarDate
        ? 'not_yet_due'
        : lastRun !== null &&
            lastRun.status === 'failed' &&
            lastRun.business_date === i.businessDate
          ? 'last_attempt_failed'
          : blockers.length > 0
            ? 'needs_resolution'
            : 'ready';
    return {
      business_date: i.businessDate,
      calendar_date: i.calendarDate,
      time_zone: i.zone,
      mode: i.open === null ? 'calendar' : 'business_day',
      days_behind_calendar: Math.round(
        (Date.parse(`${i.calendarDate}T00:00:00Z`) - Date.parse(`${i.businessDate}T00:00:00Z`)) /
          86_400_000,
      ),
      open_since: i.open === null ? null : i.open.opened_at.toISOString(),
      next_business_date: addDays(i.businessDate, 1),
      can_close: i.businessDate <= i.calendarDate,
      audit_state: auditState,
      blockers,
      exceptions: i.exceptions,
      arrivals_pending: i.pending,
      departures_overdue: i.dueOut,
      in_house: i.inHouse.length,
      balances_open: i.inHouse.filter((r) => r.balance !== null && !isZero(r.balance.amount))
        .length,
      reconciliation: i.reconciliation,
      last_run: lastRun === null ? null : runView(lastRun),
    };
  }

  async history(propertyId: string): Promise<BusinessDayView[]> {
    requirePermission('frontdesk:night_audit:read', { propertyId });
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.fd_business_day')
          .selectAll()
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .orderBy('business_date', 'desc')
          .limit(60)
          .execute()
      ).map(view),
    );
  }

  /** Every audit execution, newest first: completed, failed (with the error) and running. */
  async runs(propertyId: string): Promise<RunView[]> {
    requirePermission('frontdesk:night_audit:read', { propertyId });
    return this.tx(async (tx) =>
      (
        await tx.db
          .selectFrom('app.fd_night_audit_run')
          .selectAll()
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .orderBy('started_at', 'desc')
          .limit(100)
          .execute()
      ).map(runView),
    );
  }

  /**
   * The closed day's snapshot, with two checks: the stored figures still hash to the stored checksum, and
   * the postings of that date today still equal the snapshot's (they differ only if something was posted
   * to the closed date afterwards, which needs `folio:posting:backdate` and is audited).
   */
  async snapshot(propertyId: string, date: string): Promise<SnapshotView> {
    requirePermission('frontdesk:night_audit:read', { propertyId });
    requirePermission('folio:read', { propertyId });
    const row = await this.tx(async (tx) =>
      tx.db
        .selectFrom('app.fd_business_day_snapshot')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('business_date', '=', date)
        .executeTakeFirst(),
    );
    if (row === undefined) throw new NotFoundError();
    const figures = row.figures as { reconciliation?: Reconciliation };
    const stored = figures.reconciliation?.postings ?? [];
    const live = buildReconciliation(
      date,
      'live',
      await this.folios.dayTotals(propertyId, date),
      [],
      [],
    ).postings;
    return {
      business_date: row.business_date,
      run_id: row.run_id,
      created_at: row.created_at.toISOString(),
      checksum: row.checksum,
      checksum_valid: checksumOf(row.figures) === row.checksum,
      postings_unchanged: canonical(live) === canonical(stored),
      figures: row.figures as Record<string, unknown>,
    };
  }

  // ---------------------------------------------------------------- close the day

  /**
   * Runs the night audit: closes the business date and opens the next.
   *
   * Pre-audit findings that block the close must be resolved (arrivals still waiting: check them in, or
   * choose to mark them no-shows) or overridden by a holder of `frontdesk:night_audit:override` with a
   * reason. The date being closed must be the one the caller saw (a stale screen cannot close the wrong
   * day) and cannot be after the calendar date. The date advances only when the final transaction
   * commits; a failed run leaves it where it was, records why, and can be retried without duplicating
   * anything that already succeeded.
   */
  async close(
    propertyId: string,
    input: CloseInput,
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('frontdesk:night_audit:run', { propertyId });
    requirePermission('reservation:read', { propertyId });
    requirePermission('folio:read', { propertyId });
    const first = await this.inspect(propertyId);
    if (input.businessDate !== first.businessDate) {
      // A retry of a close that already happened (same key) gets its stored answer; anything else is stale.
      return this.tx((tx) =>
        this.idempotency.run(tx, FRONTDESK_MANIFEST, request, () => {
          throw new StateConflictError('frontdesk.business_date_changed');
        }),
      );
    }
    const current = first.businessDate;
    if (current > first.calendarDate)
      throw new StateConflictError('frontdesk.business_day_in_future');
    if (input.markNoShows && first.pending.length > 0)
      requirePermission('reservation:stay:manage', { propertyId });
    const overrides = this.settle(first.exceptions, input, propertyId);

    const actor = currentContext().actor.id;
    const run = await this.startRun(
      propertyId,
      current,
      input.markNoShows,
      first,
      overrides,
      actor,
    );
    const steps: Record<string, unknown> = {};
    try {
      // 1. Arrivals that never came: marked no-shows when asked (B2 rules and permission apply).
      let noShows = await this.earlierNoShows(propertyId, current);
      if (input.markNoShows) {
        for (const r of await this.reservations.pendingArrivals(propertyId, current)) {
          try {
            await this.reservations.noShow(propertyId, r.id, r.version, current);
            noShows += 1;
          } catch (error) {
            // Already processed by an earlier attempt or another user: not marked twice.
            if (!(error instanceof StateConflictError)) throw error;
          }
        }
      }
      steps.no_shows = { marked_in_total: noShows };
      await this.progress(run.id, steps);

      // 2. Room nights due by this date and not yet posted (idempotent by night; none is posted twice).
      // (Nights found missing by the pre-audit check above were posted when the folios were read for it.)
      let nights = first.unpostedNights;
      for (const id of await this.reservations.chargeableReservations(propertyId)) {
        const missing = await this.folios.unpostedRoomNights(propertyId, id, current);
        if (missing.length === 0) continue;
        await this.folios.postDueRoomCharges(propertyId, id);
        nights += missing.length;
      }
      steps.room_charges = { nights_posted: nights };
      await this.progress(run.id, steps);

      // 3. Freeze the day. From the moment this commits, every financial write (folio posting, payment
      // capture, refund, check-in or check-out) either committed earlier and is in what we read next, or is
      // refused until the date has advanced. Nothing can land on this date any more.
      await this.freezeDay(propertyId, current, run.id, first.zone);
      steps.freeze = { business_date: current };
      await this.progress(run.id, steps, propertyId);

      // 4. Look again, under the freeze: this is the consistent state the snapshot records. Anything that
      // appeared since the first look (a capture whose folio posting is pending, say) blocks the close.
      const last = await this.inspect(propertyId);
      if (last.businessDate !== current)
        throw new StateConflictError('frontdesk.business_date_changed');
      this.settle(last.exceptions, { ...input, markNoShows: false }, propertyId);
      const closedAt = new Date();
      const figures = this.figures(last, {
        runId: run.id,
        attempt: run.attempt,
        closedAt,
        noShows,
        nightsPosted: nights,
        overrides,
      });
      const checksum = checksumOf(figures);
      steps.snapshot = { checksum };
      await this.progress(run.id, steps, propertyId);

      // 5. The advance: re-verifies the freeze, then snapshot, close, open, complete, audit and event,
      // atomically.
      const result = await this.advance(propertyId, {
        request,
        current,
        zone: last.zone,
        closedAt,
        actor,
        run,
        figures,
        checksum,
        steps,
        noShows,
      });
      this.cache.delete(`${currentContext().tenant.organizationId}:${propertyId}`);
      if (result.replayed === true) return result;

      // 6. The new night's room charges. The date has advanced, so a failure here does not undo the
      // audit: it is recorded, and the worker's posting job (or the next check-in or folio read) posts them.
      let nextNight: 'posted' | 'deferred' = 'posted';
      try {
        for (const id of await this.reservations.chargeableReservations(propertyId))
          await this.folios.postDueRoomCharges(propertyId, id);
      } catch {
        nextNight = 'deferred';
      }
      await this.afterAdvance(run.id, { ...steps, next_night_charges: nextNight });
      return {
        ...result,
        body: { ...(result.body as DayCloseResult), next_night_charges: nextNight },
      };
    } catch (error) {
      await this.failRun(propertyId, run.id, steps, error);
      throw error;
    }
  }

  // ---------------------------------------------------------------- internals: the run

  /**
   * Freezes the open business day for this run. A property's first close creates its first day here (it
   * began at the start of its current calendar date). Takes the posting lock exclusively, so it waits for
   * writes already in flight to commit; the freeze then keeps new ones out until the date advances, the
   * run fails, or the freeze lapses (database time).
   */
  private async freezeDay(
    propertyId: string,
    current: string,
    runId: string,
    zone: string,
  ): Promise<void> {
    await this.tx(async (tx) => {
      await lockPostingExclusive(tx, propertyId, QUIESCE_MS);
      const orgId = tx.context.tenant.organizationId;
      const open = await tx.db
        .selectFrom('app.fd_business_day')
        .select('business_date')
        .where('organization_id', '=', orgId)
        .where('property_id', '=', propertyId)
        .where('status', '=', 'open')
        .executeTakeFirst();
      if (open === undefined)
        await tx.db
          .insertInto('app.fd_business_day')
          .values({
            organization_id: orgId,
            property_id: propertyId,
            business_date: current,
            status: 'open',
            opened_at: startOfDay(current, zone),
            time_zone: zone,
            tzdb_version: process.versions.tz ?? 'unknown',
          })
          .execute();
      else if (open.business_date !== current)
        throw new StateConflictError('frontdesk.business_date_changed');
      const frozen = await freezeBusinessDay(tx, propertyId, runId, FREEZE_SECONDS);
      if (frozen === null) throw new StateConflictError('frontdesk.night_audit_in_progress');
    });
  }

  /** Records the start of an execution. One at a time per property; a stalled one is superseded. */
  private async startRun(
    propertyId: string,
    businessDate: string,
    markNoShows: boolean,
    seen: Inspection,
    overrides: readonly AppliedOverride[],
    actor: string,
  ): Promise<{ id: string; attempt: number }> {
    const now = new Date();
    try {
      return await this.tx(async (tx) => {
        const orgId = tx.context.tenant.organizationId;
        const running = await tx.db
          .selectFrom('app.fd_night_audit_run')
          .select(['id', 'heartbeat_at'])
          .where('organization_id', '=', orgId)
          .where('property_id', '=', propertyId)
          .where('status', '=', 'running')
          .forUpdate()
          .executeTakeFirst();
        if (running !== undefined) {
          if (running.heartbeat_at.getTime() > now.getTime() - STALE_RUN_MS)
            throw new StateConflictError('frontdesk.night_audit_in_progress');
          await releaseBusinessDay(tx, propertyId, running.id);
          await tx.db
            .updateTable('app.fd_night_audit_run')
            .set({
              status: 'failed',
              finished_at: now,
              error_code: 'frontdesk.interrupted',
              error_detail:
                'The run stopped reporting progress and was superseded by a new attempt. Nothing it had committed was repeated.',
            })
            .where('organization_id', '=', orgId)
            .where('id', '=', running.id)
            .where('status', '=', 'running')
            .execute();
        }
        const previous = await tx.db
          .selectFrom('app.fd_night_audit_run')
          .select((eb) => eb.fn.max<number>('attempt').as('latest'))
          .where('organization_id', '=', orgId)
          .where('property_id', '=', propertyId)
          .where('business_date', '=', businessDate)
          .executeTakeFirst();
        const attempt = Number(previous?.latest ?? 0) + 1;
        const id = uuidv7();
        await tx.db
          .insertInto('app.fd_night_audit_run')
          .values({
            id,
            organization_id: orgId,
            property_id: propertyId,
            business_date: businessDate,
            attempt,
            status: 'running',
            started_at: now,
            started_by: actor,
            heartbeat_at: now,
            mark_no_shows: markNoShows,
            exceptions: JSON.stringify(
              seen.exceptions.map((e) => ({ code: e.code, severity: e.severity, count: e.count })),
            ),
            overrides: JSON.stringify(overrides),
            steps: JSON.stringify({}),
          })
          .execute();
        return { id, attempt };
      });
    } catch (error) {
      if (isUniqueViolation(error))
        throw new StateConflictError('frontdesk.night_audit_in_progress');
      throw error;
    }
  }

  private progress(
    runId: string,
    steps: Record<string, unknown>,
    /** Given once the day is frozen: the freeze is extended with every step. */
    frozenProperty?: string,
  ): Promise<void> {
    return this.tx(async (tx) => {
      if (frozenProperty !== undefined) {
        const held = await freezeBusinessDay(tx, frozenProperty, runId, FREEZE_SECONDS);
        if (held === null) throw new StateConflictError('frontdesk.freeze_lost');
      }
      await tx.db
        .updateTable('app.fd_night_audit_run')
        .set({ steps: JSON.stringify(steps), heartbeat_at: new Date() })
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('id', '=', runId)
        .where('status', '=', 'running')
        .execute();
    });
  }

  private async afterAdvance(runId: string, steps: Record<string, unknown>): Promise<void> {
    try {
      await this.tx(async (tx) => {
        await tx.db
          .updateTable('app.fd_night_audit_run')
          .set({ steps: JSON.stringify(steps) })
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('id', '=', runId)
          .where('status', '=', 'completed')
          .execute();
      });
    } catch {
      // The audit itself is complete; this is only the progress note about the new night's charges.
    }
  }

  private async failRun(
    propertyId: string,
    runId: string,
    steps: Record<string, unknown>,
    error: unknown,
  ): Promise<void> {
    const code = error instanceof StateConflictError ? error.code : 'frontdesk.audit_step_failed';
    const detail =
      error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : 'unknown error';
    try {
      await this.tx(async (tx) => {
        // A failed run lifts its freeze: the property posts again, on the same business date.
        await releaseBusinessDay(tx, propertyId, runId);
        await tx.db
          .updateTable('app.fd_night_audit_run')
          .set({
            status: 'failed',
            finished_at: new Date(),
            error_code: code,
            error_detail: detail,
            steps: JSON.stringify(steps),
          })
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('id', '=', runId)
          .where('status', '=', 'running')
          .execute();
      });
    } catch {
      // The run stays `running` and is superseded once it is stale; the original error is what matters.
    }
  }

  /** No-shows marked for this date by earlier, failed attempts (a retry does not forget them). */
  private async earlierNoShows(propertyId: string, date: string): Promise<number> {
    const rows = await this.tx(async (tx) =>
      tx.db
        .selectFrom('app.fd_night_audit_run')
        .select('steps')
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('business_date', '=', date)
        .where('status', '=', 'failed')
        .limit(100)
        .execute(),
    );
    return rows.reduce((max, r) => {
      const n = (r.steps as { no_shows?: { marked_in_total?: number } } | null)?.no_shows
        ?.marked_in_total;
      return typeof n === 'number' && n > max ? n : max;
    }, 0);
  }

  /** The one transaction that moves the date. Everything in it commits together or not at all. */
  private async advance(
    propertyId: string,
    p: {
      request: IdempotentRequest;
      current: string;
      zone: string;
      closedAt: Date;
      actor: string;
      run: { id: string; attempt: number };
      figures: Record<string, unknown>;
      checksum: string;
      steps: Record<string, unknown>;
      noShows: number;
    },
  ): Promise<WriteResult> {
    const next = addDays(p.current, 1);
    try {
      return await this.tx((tx) =>
        this.idempotency.run(tx, FRONTDESK_MANIFEST, p.request, async () => {
          const orgId = tx.context.tenant.organizationId;
          // The advance holds the posting lock exclusively until it commits, and proves the freeze is
          // still this run's and still live: otherwise something may have been posted, so nothing closes.
          await lockPostingExclusive(tx, propertyId, QUIESCE_MS);
          if (!(await isBusinessDayFreezeValid(tx, propertyId, p.run.id, p.current)))
            throw new StateConflictError('frontdesk.freeze_lost');
          const day = await tx.db
            .selectFrom('app.fd_business_day')
            .selectAll()
            .where('organization_id', '=', orgId)
            .where('property_id', '=', propertyId)
            .where('business_date', '=', p.current)
            .forUpdate()
            .executeTakeFirst();
          if (day === undefined || day.status !== 'open')
            throw new StateConflictError('frontdesk.business_day_closed');
          // The run must still be this attempt's (not superseded as stalled by another attempt).
          const completed = await tx.db
            .updateTable('app.fd_night_audit_run')
            .set({
              status: 'completed',
              finished_at: p.closedAt,
              next_business_date: next,
              steps: JSON.stringify({ ...p.steps, advance: { closed: p.current, opened: next } }),
              heartbeat_at: p.closedAt,
            })
            .where('organization_id', '=', orgId)
            .where('id', '=', p.run.id)
            .where('status', '=', 'running')
            .executeTakeFirst();
          if (completed === undefined || completed.numUpdatedRows === 0n)
            throw new StateConflictError('frontdesk.night_audit_superseded');
          await tx.db
            .insertInto('app.fd_business_day_snapshot')
            .values({
              id: uuidv7(),
              organization_id: orgId,
              property_id: propertyId,
              business_date: p.current,
              run_id: p.run.id,
              figures: JSON.stringify(p.figures),
              checksum: p.checksum,
              created_by: p.actor,
            })
            .execute();
          await tx.db
            .updateTable('app.fd_business_day')
            .set({
              status: 'closed',
              closed_at: p.closedAt,
              closed_by: p.actor,
              freeze_run_id: null,
              freeze_until: null,
              summary: JSON.stringify(p.figures),
              version: day.version + 1,
            })
            .where('organization_id', '=', orgId)
            .where('property_id', '=', propertyId)
            .where('business_date', '=', p.current)
            .where('status', '=', 'open')
            .executeTakeFirstOrThrow();
          await tx.db
            .insertInto('app.fd_business_day')
            .values({
              organization_id: orgId,
              property_id: propertyId,
              business_date: next,
              status: 'open',
              opened_at: p.closedAt,
              time_zone: p.zone,
              tzdb_version: process.versions.tz ?? 'unknown',
            })
            .execute();
          await appendAudit(tx, FRONTDESK_MANIFEST, {
            table: 'app.fd_business_day',
            action: 'frontdesk.business_day.closed',
            entityType: 'business_day',
            entityId: propertyId,
            entityVersion: day.version + 1,
            propertyId,
            changes: {
              business_date: { before: p.current, after: next },
              status: { before: 'open', after: 'closed' },
              closed_at: { after: p.closedAt.toISOString() },
            },
          });
          await appendAudit(tx, FRONTDESK_MANIFEST, {
            table: 'app.fd_night_audit_run',
            action: 'frontdesk.night_audit.completed',
            entityType: 'night_audit_run',
            entityId: p.run.id,
            entityVersion: null,
            propertyId,
            changes: {
              business_date: { after: p.current },
              attempt: { after: p.run.attempt },
              status: { before: 'running', after: 'completed' },
              next_business_date: { after: next },
              overrides: { after: p.figures.overrides ?? [] },
            },
          });
          await publishEvent(
            tx,
            BusinessDayClosed,
            { business_date: p.current, next_business_date: next },
            { propertyId },
          );
          const body: DayCloseResult = {
            run_id: p.run.id,
            closed_date: p.current,
            next_business_date: next,
            no_shows_marked: p.noShows,
            summary: p.figures,
            snapshot_checksum: p.checksum,
          };
          return { status: 201, headers: {}, body };
        }),
      );
    } catch (error) {
      if (isUniqueViolation(error)) throw new StateConflictError('frontdesk.business_day_closed');
      throw error;
    }
  }

  // ---------------------------------------------------------------- internals: findings and figures

  /** Decides which blockers stand in the way, given the options chosen; returns the overrides applied. */
  private settle(
    exceptions: readonly AuditException[],
    input: Pick<CloseInput, 'markNoShows' | 'overrides'>,
    propertyId: string,
  ): AppliedOverride[] {
    const applied: AppliedOverride[] = [];
    for (const e of exceptions) {
      if (e.severity !== 'blocker') continue;
      if (e.code === 'arrivals_pending' && input.markNoShows) continue;
      const override = input.overrides.find((o) => o.code === e.code);
      if (e.overridable && override !== undefined) {
        requirePermission('frontdesk:night_audit:override', { propertyId });
        if (override.reason.trim().length < 3)
          throw new ValidationError([
            { path: 'overrides', message: 'a reason of at least 3 characters is required' },
          ]);
        applied.push({
          code: e.code,
          reason: override.reason.trim(),
          by: currentContext().actor.id,
        });
        continue;
      }
      throw new StateConflictError(`frontdesk.${e.code}`);
    }
    return applied;
  }

  /** Reads everything the pre-audit checklist and the reconciliation need, as at this moment. */
  private async inspect(propertyId: string): Promise<Inspection> {
    const open = await this.openDay(propertyId);
    const calendarDate = await this.reservations.propertyCalendarToday(propertyId);
    const zone = await this.reservations.propertyTimeZone(propertyId);
    const businessDate = open?.business_date ?? calendarDate;
    const next = addDays(businessDate, 1);
    const windowStart = open?.opened_at ?? startOfDay(businessDate, zone);
    const pendingViews = await this.reservations.pendingArrivals(propertyId, businessDate);
    const desk = await this.reservations.frontDesk(propertyId, businessDate);
    const tomorrowDesk = await this.reservations.frontDesk(propertyId, next);
    // Missing room nights are read first: reading a folio balance posts any night that is due (F1), which
    // would hide the gap from this check.
    const unpostedViews: { view: ReservationView; nights: string[] }[] = [];
    for (const v of desk.in_house) {
      const nights = await this.folios.unpostedRoomNights(propertyId, v.id, businessDate);
      if (nights.length > 0) unpostedViews.push({ view: v, nights });
    }
    const [pending, inHouse, tomorrow] = await Promise.all([
      this.frontDesk.rowsFor(propertyId, pendingViews, false),
      this.frontDesk.rowsFor(propertyId, desk.in_house, true),
      this.frontDesk.rowsFor(
        propertyId,
        tomorrowDesk.arrivals.filter((r) => r.status === 'confirmed'),
        false,
      ),
    ]);
    const unposted = unpostedViews.flatMap((u) => {
      const row = inHouse.find((r) => r.reservation_id === u.view.id);
      return row === undefined ? [] : [{ row, nights: u.nights }];
    });
    const pendingMoney = await this.payments.pendingItems(propertyId);
    const reconciliation = buildReconciliation(
      businessDate,
      'live',
      await this.folios.dayTotals(propertyId, businessDate),
      await this.payments.totalsForDate(propertyId, businessDate, windowStart, new Date()),
      inHouse.flatMap((r) => (r.balance === null ? [] : [r.balance])),
    );

    const dueOut = inHouse.filter((r) => r.departure <= businessDate);
    const overdue = inHouse.filter((r) => r.departure < businessDate);
    const dueToday = inHouse.filter((r) => r.departure === businessDate);
    const owing = (rows: readonly StayRow[]) =>
      rows.filter((r) => r.balance !== null && !isZero(r.balance.amount));
    const noRoom = inHouse.filter((r) => r.room === null);
    const exceptions: AuditException[] = [];
    const add = (e: AuditException) => {
      if (e.count > 0) exceptions.push(e);
    };
    if (businessDate > calendarDate)
      add({
        code: 'business_day_in_future',
        severity: 'blocker',
        title: 'This business date has not started on the calendar yet',
        detail: `The business date is ${businessDate}; today is ${calendarDate} in the property's time zone (${zone}).`,
        count: 1,
        records: [],
        resolution: 'Wait until the calendar reaches this date. It cannot be closed early.',
        resolved_by: 'none',
        overridable: false,
      });
    add({
      code: 'arrivals_pending',
      severity: 'blocker',
      title: 'Arrivals have not checked in',
      detail:
        'Confirmed reservations due on or before this business date have not arrived. They must be checked in or processed as no-shows before the day can close.',
      count: pending.length,
      records: reservationRecords(pending),
      resolution:
        'Check them in, or choose "mark remaining arrivals as no-shows" when closing (needs the stay-management permission).',
      resolved_by: 'no_show_option',
      overridable: false,
    });
    add({
      code: 'in_house_without_room',
      severity: 'blocker',
      title: 'Guests in house with no room assigned',
      detail: 'Occupancy cannot be reconciled for reservations that are in house without a room.',
      count: noRoom.length,
      records: reservationRecords(noRoom),
      resolution: 'Assign a room to each reservation, or close with an override and a reason.',
      resolved_by: 'override',
      overridable: true,
    });
    for (const d of reconciliation.discrepancies)
      add({
        code: d.code,
        severity: 'blocker',
        title:
          d.code === 'payment_postings_mismatch'
            ? 'Payments captured do not match folio payment postings'
            : 'Refunds succeeded do not match folio refund postings',
        detail: `${d.currency}: ${d.expected} recorded by payments, ${d.actual} on the folios. ${d.detail}`,
        count: 1,
        records: [],
        resolution:
          'Wait for the postings to finish and check again. If it persists, investigate: a day is never closed over a payment or refund the folios do not show.',
        resolved_by: 'staff',
        overridable: false,
      });
    add({
      code: 'departures_overdue',
      severity: 'warning',
      title: 'Overdue departures: guests still in house past their departure date',
      detail:
        'These guests should have left before this business date. Their rooms stay occupied and no further nights are charged beyond the booked stay.',
      count: overdue.length,
      records: reservationRecords(overdue),
      resolution: 'Check the guests out (settle the folio), or contact them about the stay.',
      resolved_by: 'staff',
      overridable: false,
    });
    add({
      code: 'departures_expected',
      severity: 'warning',
      title: 'Expected departures not yet checked out',
      detail: 'These guests are due to leave on this business date and are still in house.',
      count: dueToday.length,
      records: reservationRecords(dueToday),
      resolution: 'Check them out before closing the day, or leave them in house if they are late.',
      resolved_by: 'staff',
      overridable: false,
    });
    const owingDeparting = owing(dueOut);
    add({
      code: 'departing_balances_open',
      severity: 'warning',
      title: 'Departing guests with an unsettled balance',
      detail: 'These folios are due to close and still show a balance.',
      count: owingDeparting.length,
      records: reservationRecords(owingDeparting),
      resolution: 'Take payment or approve the balance at check-out.',
      resolved_by: 'staff',
      overridable: false,
    });
    const owingStaying = owing(inHouse.filter((r) => r.departure > businessDate));
    add({
      code: 'in_house_balances',
      severity: 'info',
      title: 'In-house folios with a balance',
      detail: 'Normal for guests still staying; reported as outstanding balances.',
      count: owingStaying.length,
      records: reservationRecords(owingStaying),
      resolution: 'None required.',
      resolved_by: 'none',
      overridable: false,
    });
    add({
      code: 'room_charges_unposted',
      severity: 'info',
      title: 'Room charges not yet posted',
      detail: `${unposted.reduce((n, u) => n + u.nights.length, 0)} room night(s) due by this business date have no charge on the folio.`,
      count: unposted.length,
      records: reservationRecords(unposted.map((u) => u.row)),
      resolution: 'The audit posts them (each night once) before taking the snapshot.',
      resolved_by: 'audit',
      overridable: false,
    });
    add({
      code: 'pending_payments',
      severity: 'warning',
      title: 'Payments still pending',
      detail: 'These payments have not been captured or failed. They are not in the day’s figures.',
      count: pendingMoney.payments.length,
      records: pendingMoney.payments.slice(0, 50).map((p) => ({
        type: 'payment',
        id: p.id,
        label: `${p.currency} ${p.amount}`,
      })),
      resolution: 'Wait for the provider, or cancel the payment attempt.',
      resolved_by: 'staff',
      overridable: false,
    });
    add({
      code: 'pending_refunds',
      severity: 'warning',
      title: 'Refunds still pending',
      detail: 'These refunds have not completed. They are not in the day’s figures.',
      count: pendingMoney.refunds.length,
      records: pendingMoney.refunds.slice(0, 50).map((p) => ({
        type: 'refund',
        id: p.id,
        label: `${p.currency} ${p.amount}`,
      })),
      resolution: 'Wait for the provider to complete the refund.',
      resolved_by: 'staff',
      overridable: false,
    });
    const unassigned = tomorrow.filter((r) => r.room === null);
    add({
      code: 'arrivals_unassigned_tomorrow',
      severity: 'info',
      title: 'Tomorrow’s arrivals without a room',
      detail: `Confirmed arrivals for ${next} that have no room assigned yet.`,
      count: unassigned.length,
      records: reservationRecords(unassigned),
      resolution: 'Assign rooms before the guests arrive.',
      resolved_by: 'staff',
      overridable: false,
    });

    return {
      open,
      businessDate,
      calendarDate,
      zone,
      windowStart,
      pending,
      inHouse,
      dueOut,
      arrivals: desk.arrivals,
      departures: desk.departures,
      exceptions,
      reconciliation,
      occupiedRooms: new Set(inHouse.flatMap((r) => (r.room === null ? [] : [r.room.id]))).size,
      unpostedNights: unposted.reduce((n, u) => n + u.nights.length, 0),
    };
  }

  /** The figures that become the snapshot: operations, the reconciliation, what was found and overridden. */
  private figures(
    i: Inspection,
    p: {
      runId: string;
      attempt: number;
      closedAt: Date;
      noShows: number;
      nightsPosted: number;
      overrides: readonly AppliedOverride[];
    },
  ): Record<string, unknown> {
    const reconciliation: Reconciliation = { ...i.reconciliation, basis: 'snapshot' };
    const figures = {
      version: 1,
      business_date: i.businessDate,
      time_zone: i.zone,
      calendar_date_at_close: i.calendarDate,
      opened_at: (i.open?.opened_at ?? i.windowStart).toISOString(),
      closed_at: p.closedAt.toISOString(),
      run: { id: p.runId, attempt: p.attempt },
      arrivals: i.arrivals.length,
      departures: i.departures.length,
      overdue_departures: i.dueOut.length,
      in_house_after_close: i.inHouse.length,
      no_shows_marked: p.noShows,
      operations: {
        arrivals_expected: i.arrivals.length,
        arrivals_checked_in: i.arrivals.filter((r) => r.status === 'in_house').length,
        departures_expected: i.departures.length,
        departures_completed: i.departures.filter((r) => r.status === 'checked_out').length,
        in_house: i.inHouse.length,
        occupied_rooms: i.occupiedRooms,
        no_shows_marked: p.noShows,
        room_nights_posted_by_audit: p.nightsPosted,
      },
      postings: reconciliation.postings,
      payments: reconciliation.payments_received,
      reconciliation,
      exceptions_at_close: i.exceptions.map((e) => ({
        code: e.code,
        severity: e.severity,
        count: e.count,
      })),
      overrides: p.overrides,
      note: 'Figures as at the close. Payments are M5 captures and successful refunds between the day opening and closing; postings are the folio postings dated this business date. Tax and outlet revenue are not available (F6 and POS are not built).',
    };
    // Plain JSON only (no undefined, no Date): what is hashed is exactly what is stored.
    return JSON.parse(JSON.stringify(figures)) as Record<string, unknown>;
  }

  private async latestRun(propertyId: string): Promise<RunRow | null> {
    return this.tx(async (tx) => {
      const row = await tx.db
        .selectFrom('app.fd_night_audit_run')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .orderBy('started_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row ?? null;
    });
  }

  private openDay(propertyId: string): Promise<DayRow | null> {
    return this.tx(async (tx) => {
      const row = await tx.db
        .selectFrom('app.fd_business_day')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('status', '=', 'open')
        .executeTakeFirst();
      return row ?? null;
    });
  }

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction<FrontDeskTables, T>(FRONTDESK_MANIFEST, work);
  }
}
