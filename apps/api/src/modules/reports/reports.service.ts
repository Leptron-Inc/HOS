import {
  appendAudit,
  isUniqueViolation,
  NotFoundError,
  StateConflictError,
  uuidv7,
  ValidationError,
  VersionConflictError,
  type IdempotencyStore,
  type IdempotentRequest,
  type Selectable,
  type TenantDatabase,
  type TenantTx,
  type WriteResult,
} from '../../kernel/public.js';
import { TIME_ZONE, type ConfigurationService } from '../configuration/public/index.js';
import type { HousekeepingService } from '../housekeeping/public/index.js';
import { requirePermission } from '../iam/public/authorizer.js';
import { divide, fromScaled, money, percent, SCALE, toScaled } from './decimal.js';
import type { InventoryService } from '../inventory/public/index.js';
import type { ReservationService } from '../reservation/public/index.js';
import { REPORTS_MANIFEST, type ReportName, type ReportsTables } from './reports.manifest.js';
import {
  KPI_CATALOGUE,
  type DashboardView,
  type DefinitionView,
  type KpiDefinition,
  type ReportCell,
  type ReportResult,
} from './public/contracts.js';

type Tx = TenantTx<ReportsTables>;
type DefinitionRow = Selectable<ReportsTables['app.rpt_definition']>;

const MAX_DAYS = 366;
const ROW_LIMIT = 100_000;

/** Permissions of the data behind each report (module map M9: access follows the source data). */
const REPORT_PERMISSIONS: Readonly<Record<ReportName, readonly string[]>> = {
  occupancy: ['reservation:read', 'inventory:room:read', 'folio:read'],
  revenue: ['folio:read'],
  payments: ['payment:read'],
  housekeeping: ['housekeeping:read'],
  guests: ['crm:guest:read', 'reservation:read'],
};

// ------------------------------------------------------------------ dates

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseDate(value: string, path: string): number {
  const time = DATE.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value)
    throw new ValidationError([{ path, message: 'must be a calendar date (YYYY-MM-DD)' }]);
  return time;
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function eachDay(from: string, to: string): string[] {
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  return days;
}

function validateRange(from: string, to: string): void {
  const start = parseDate(from, 'from');
  const end = parseDate(to, 'to');
  if (end < start) throw new ValidationError([{ path: 'to', message: 'must not be before from' }]);
  if ((end - start) / 86_400_000 + 1 > MAX_DAYS)
    throw new ValidationError([{ path: 'to', message: `at most ${MAX_DAYS} days` }]);
}

/**
 * The business date can lag the calendar date (a late night audit), so events are read from this many
 * days either side of the period and mapped to business dates; a lag longer than this is not reported.
 */
const LAG_DAYS = 15;

function can(permission: string, propertyId: string): boolean {
  try {
    requirePermission(permission, { propertyId });
    return true;
  } catch {
    return false;
  }
}

function requireAll(permissions: readonly string[], propertyId: string): void {
  for (const permission of permissions) requirePermission(permission, { propertyId });
}

function kpiVersions(...codes: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const code of codes) {
    const kpi: KpiDefinition | undefined = KPI_CATALOGUE.find((k) => k.code === code);
    if (kpi === undefined) throw new Error(`unknown KPI ${code}`);
    out[code] = kpi.version;
  }
  return out;
}

/** The currency with the largest absolute total; others are reported as a warning, not mixed in. */
function primaryCurrency(totals: ReadonlyMap<string, bigint>): {
  currency: string | null;
  warnings: string[];
} {
  let best: string | null = null;
  let bestValue = -1n;
  for (const [currency, value] of totals) {
    const abs = value < 0n ? -value : value;
    if (abs > bestValue || (abs === bestValue && best !== null && currency < best)) {
      best = currency;
      bestValue = abs;
    }
  }
  return {
    currency: best,
    warnings: totals.size > 1 ? ['mixed_currencies: only the largest currency is shown'] : [],
  };
}

interface Frame {
  readonly zone: string;
  /** The business date (the open business day, or the calendar date before the first day close). */
  readonly today: string;
  /** The business date an instant belongs to. */
  readonly dayOf: (instant: Date) => string;
}

interface OccupancyDay {
  readonly date: string;
  readonly available: number;
  readonly occupied: number;
  readonly roomRevenue: bigint;
}

/**
 * M9 Reports & Analytics (module map M9; MM-10). Reporting only: the read models are filled from
 * other modules' events and are never a source of truth. Reading a report needs the permissions of
 * the data it covers. Known limits (not hidden): read models start with the events delivered after
 * M9 was deployed (no historical backfill), room availability uses the rooms active when the report
 * runs, and scheduled and background reports, BI export and the reports of modules that do not
 * exist yet are not implemented.
 */
export class ReportsService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly idempotency: IdempotencyStore,
    private readonly inventory: InventoryService,
    private readonly reservations: ReservationService,
    private readonly housekeeping: HousekeepingService,
    private readonly configuration: ConfigurationService,
  ) {}

  // ---------------------------------------------------------------- consumers

  /** B2 lifecycle snapshot: replaces the stay only with a newer version of the same reservation. */
  async onStay(
    tx: Tx,
    p: {
      reservation_id: string;
      guest_id: string;
      property_id: string;
      arrival: string;
      departure: string;
      status: string;
      version: number;
      assigned_room_id?: string | null;
      business_date?: string;
    },
  ): Promise<void> {
    const checkedOutOn = p.status === 'checked_out' ? (p.business_date ?? null) : null;
    const inserted = await tx.db
      .insertInto('app.rpt_stay')
      .values({
        organization_id: tx.context.tenant.organizationId,
        property_id: p.property_id,
        reservation_id: p.reservation_id,
        guest_id: p.guest_id,
        arrival: p.arrival,
        departure: p.departure,
        status: p.status,
        room_id: p.assigned_room_id ?? null,
        checked_out_on: checkedOutOn,
        source_version: p.version,
      })
      .onConflict((oc) => oc.columns(['organization_id', 'reservation_id']).doNothing())
      .returning('reservation_id')
      .executeTakeFirst();
    if (inserted !== undefined) return;
    // Existing stay: apply only a newer version; the assigned room and the check-out date, once
    // known, are kept when a later snapshot does not repeat them.
    await tx.db
      .updateTable('app.rpt_stay')
      .set({
        guest_id: p.guest_id,
        arrival: p.arrival,
        departure: p.departure,
        status: p.status,
        ...(p.assigned_room_id !== undefined && p.assigned_room_id !== null
          ? { room_id: p.assigned_room_id }
          : {}),
        ...(checkedOutOn !== null ? { checked_out_on: checkedOutOn } : {}),
        source_version: p.version,
        updated_at: new Date(),
      })
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('reservation_id', '=', p.reservation_id)
      .where('source_version', '<', p.version)
      .execute();
  }

  /** F1 posting or reversal: counted once per posting; only revenue kinds are kept. */
  async onPosting(
    tx: Tx,
    p: {
      posting_id: string;
      kind: string;
      amount: string;
      currency: string;
      business_date?: string;
      corrected_kind?: string;
    },
    propertyId: string,
    occurredAt: string,
  ): Promise<void> {
    const effective = p.kind === 'reversal' ? p.corrected_kind : p.kind;
    const bucket =
      effective === 'room_charge'
        ? 'room'
        : effective === 'charge'
          ? 'charge'
          : effective === 'allowance'
            ? 'allowance'
            : null;
    if (bucket === null) return;
    await tx.db
      .insertInto('app.rpt_posting')
      .values({
        organization_id: tx.context.tenant.organizationId,
        property_id: propertyId,
        posting_id: p.posting_id,
        business_date: p.business_date ?? occurredAt.slice(0, 10),
        bucket,
        amount: p.amount,
        currency: p.currency,
      })
      .onConflict((oc) => oc.columns(['organization_id', 'posting_id']).doNothing())
      .execute();
  }

  async onPayment(
    tx: Tx,
    eventId: string,
    kind: 'captured' | 'refunded',
    p: { method: string; amount: string; currency: string; business_date?: string | undefined },
    propertyId: string,
    occurredAt: string,
  ): Promise<void> {
    await tx.db
      .insertInto('app.rpt_payment_event')
      .values({
        organization_id: tx.context.tenant.organizationId,
        property_id: propertyId,
        event_id: eventId,
        occurred_at: new Date(occurredAt),
        kind,
        method: p.method,
        amount: p.amount,
        currency: p.currency,
        business_date: p.business_date ?? null,
      })
      .onConflict((oc) => oc.columns(['organization_id', 'event_id']).doNothing())
      .execute();
  }

  async onHousekeeping(
    tx: Tx,
    eventId: string,
    kind: 'task_completed' | 'inspection_approved' | 'inspection_rejected',
    taskKind: string | null,
    propertyId: string,
    occurredAt: string,
  ): Promise<void> {
    await tx.db
      .insertInto('app.rpt_hk_event')
      .values({
        organization_id: tx.context.tenant.organizationId,
        property_id: propertyId,
        event_id: eventId,
        occurred_at: new Date(occurredAt),
        kind,
        task_kind: taskKind,
      })
      .onConflict((oc) => oc.columns(['organization_id', 'event_id']).doNothing())
      .execute();
  }

  async onGuestCreated(
    tx: Tx,
    eventId: string,
    propertyId: string | null,
    occurredAt: string,
  ): Promise<void> {
    await tx.db
      .insertInto('app.rpt_guest_event')
      .values({
        organization_id: tx.context.tenant.organizationId,
        property_id: propertyId,
        event_id: eventId,
        occurred_at: new Date(occurredAt),
      })
      .onConflict((oc) => oc.columns(['organization_id', 'event_id']).doNothing())
      .execute();
  }

  // ---------------------------------------------------------------- catalogue

  kpis(): readonly KpiDefinition[] {
    return KPI_CATALOGUE;
  }

  // ---------------------------------------------------------------- reports

  async occupancy(propertyId: string, from: string, to: string): Promise<ReportResult> {
    requireAll(REPORT_PERMISSIONS.occupancy, propertyId);
    validateRange(from, to);
    const frame = await this.frame(propertyId);
    const { days, currency, warnings, asOf } = await this.occupancyDays(
      propertyId,
      from,
      to,
      frame,
    );

    const rows = days.map((d) => ({
      date: d.date,
      rooms_available: d.available,
      rooms_occupied: d.occupied,
      occupancy_pct: percent(d.occupied, d.available),
      room_revenue: fromScaled(d.roomRevenue),
      adr: money(divide(d.roomRevenue, BigInt(d.occupied) * SCALE)),
      revpar: money(divide(d.roomRevenue, BigInt(d.available) * SCALE)),
    }));
    const available = days.reduce((n, d) => n + d.available, 0);
    const occupied = days.reduce((n, d) => n + d.occupied, 0);
    const revenue = days.reduce((n, d) => n + d.roomRevenue, 0n);
    return this.result('occupancy', propertyId, from, to, frame, asOf, {
      kpis: kpiVersions(
        'rooms_available',
        'rooms_occupied',
        'occupancy_pct',
        'room_revenue',
        'adr',
        'revpar',
      ),
      currency,
      warnings,
      columns: [
        'date',
        'rooms_available',
        'rooms_occupied',
        'occupancy_pct',
        'room_revenue',
        'adr',
        'revpar',
      ],
      rows,
      totals: {
        date: 'total',
        rooms_available: available,
        rooms_occupied: occupied,
        occupancy_pct: percent(occupied, available),
        room_revenue: fromScaled(revenue),
        adr: money(divide(revenue, BigInt(occupied) * SCALE)),
        revpar: money(divide(revenue, BigInt(available) * SCALE)),
      },
    });
  }

  async revenue(propertyId: string, from: string, to: string): Promise<ReportResult> {
    requireAll(REPORT_PERMISSIONS.revenue, propertyId);
    validateRange(from, to);
    const frame = await this.frame(propertyId);
    const { postings, asOf } = await this.postings(propertyId, from, to);
    const currencyTotals = new Map<string, bigint>();
    for (const p of postings) {
      currencyTotals.set(p.currency, (currencyTotals.get(p.currency) ?? 0n) + p.amount);
    }
    const { currency, warnings } = primaryCurrency(currencyTotals);
    const perDay = new Map<string, { room: bigint; charge: bigint; allowance: bigint }>();
    for (const d of eachDay(from, to)) perDay.set(d, { room: 0n, charge: 0n, allowance: 0n });
    for (const p of postings) {
      if (p.currency !== currency) continue;
      const day = perDay.get(p.date);
      if (day !== undefined) day[p.bucket] += p.amount;
    }
    const total = { room: 0n, charge: 0n, allowance: 0n };
    const rows = [...perDay].map(([date, v]) => {
      total.room += v.room;
      total.charge += v.charge;
      total.allowance += v.allowance;
      return {
        date,
        room_revenue: fromScaled(v.room),
        other_charges: fromScaled(v.charge),
        allowances: fromScaled(v.allowance),
        total_revenue: fromScaled(v.room + v.charge + v.allowance),
      };
    });
    return this.result('revenue', propertyId, from, to, frame, asOf, {
      kpis: kpiVersions('room_revenue', 'total_revenue'),
      currency,
      warnings,
      columns: ['date', 'room_revenue', 'other_charges', 'allowances', 'total_revenue'],
      rows,
      totals: {
        date: 'total',
        room_revenue: fromScaled(total.room),
        other_charges: fromScaled(total.charge),
        allowances: fromScaled(total.allowance),
        total_revenue: fromScaled(total.room + total.charge + total.allowance),
      },
    });
  }

  async payments(propertyId: string, from: string, to: string): Promise<ReportResult> {
    requireAll(REPORT_PERMISSIONS.payments, propertyId);
    validateRange(from, to);
    const frame = await this.frame(propertyId);
    const events = await this.tx(async (tx) => {
      const rows = await tx.db
        .selectFrom('app.rpt_payment_event')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('occurred_at', '>=', new Date(`${addDays(from, -LAG_DAYS)}T00:00:00Z`))
        .where('occurred_at', '<', new Date(`${addDays(to, LAG_DAYS)}T00:00:00Z`))
        .limit(ROW_LIMIT)
        .execute();
      return rows;
    });
    const inRange = events
      .map((e) => ({ ...e, date: e.business_date ?? frame.dayOf(e.occurred_at) }))
      .filter((e) => e.date >= from && e.date <= to);
    const currencyTotals = new Map<string, bigint>();
    for (const e of inRange)
      currencyTotals.set(e.currency, (currencyTotals.get(e.currency) ?? 0n) + toScaled(e.amount));
    const { currency, warnings } = primaryCurrency(currencyTotals);
    const cells = new Map<
      string,
      { date: string; method: string; captured: bigint; refunded: bigint }
    >();
    for (const e of inRange) {
      if (e.currency !== currency) continue;
      const key = `${e.date}|${e.method}`;
      const cell = cells.get(key) ?? { date: e.date, method: e.method, captured: 0n, refunded: 0n };
      if (e.kind === 'captured') cell.captured += toScaled(e.amount);
      else cell.refunded += toScaled(e.amount);
      cells.set(key, cell);
    }
    const ordered = [...cells.values()].sort((a, b) =>
      a.date === b.date ? a.method.localeCompare(b.method) : a.date.localeCompare(b.date),
    );
    let captured = 0n;
    let refunded = 0n;
    const rows = ordered.map((c) => {
      captured += c.captured;
      refunded += c.refunded;
      return {
        date: c.date,
        method: c.method,
        captured: fromScaled(c.captured),
        refunded: fromScaled(c.refunded),
        net: fromScaled(c.captured - c.refunded),
      };
    });
    return this.result(
      'payments',
      propertyId,
      from,
      to,
      frame,
      latest(events.map((e) => e.occurred_at)),
      {
        kpis: kpiVersions('payments_net'),
        currency,
        warnings,
        columns: ['date', 'method', 'captured', 'refunded', 'net'],
        rows,
        totals: {
          date: 'total',
          method: null,
          captured: fromScaled(captured),
          refunded: fromScaled(refunded),
          net: fromScaled(captured - refunded),
        },
      },
    );
  }

  async housekeepingReport(propertyId: string, from: string, to: string): Promise<ReportResult> {
    requireAll(REPORT_PERMISSIONS.housekeeping, propertyId);
    validateRange(from, to);
    const frame = await this.frame(propertyId);
    const events = await this.tx((tx) =>
      tx.db
        .selectFrom('app.rpt_hk_event')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('occurred_at', '>=', new Date(`${addDays(from, -LAG_DAYS)}T00:00:00Z`))
        .where('occurred_at', '<', new Date(`${addDays(to, LAG_DAYS)}T00:00:00Z`))
        .limit(ROW_LIMIT)
        .execute(),
    );
    const blank = () => ({
      tasks_completed: 0,
      checkout_tasks: 0,
      stayover_tasks: 0,
      deep_clean_tasks: 0,
      inspections_approved: 0,
      inspections_rejected: 0,
    });
    const perDay = new Map(eachDay(from, to).map((d) => [d, blank()]));
    for (const e of events) {
      const day = perDay.get(frame.dayOf(e.occurred_at));
      if (day === undefined) continue;
      if (e.kind === 'task_completed') {
        day.tasks_completed += 1;
        if (e.task_kind === 'checkout') day.checkout_tasks += 1;
        else if (e.task_kind === 'stayover') day.stayover_tasks += 1;
        else if (e.task_kind === 'deep_clean') day.deep_clean_tasks += 1;
      } else if (e.kind === 'inspection_approved') day.inspections_approved += 1;
      else day.inspections_rejected += 1;
    }
    const total = blank();
    const rows = [...perDay].map(([date, v]) => {
      for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += v[key];
      return { date, ...v };
    });
    return this.result(
      'housekeeping',
      propertyId,
      from,
      to,
      frame,
      latest(events.map((e) => e.occurred_at)),
      {
        kpis: kpiVersions('tasks_completed'),
        currency: null,
        warnings: [],
        columns: [
          'date',
          'tasks_completed',
          'checkout_tasks',
          'stayover_tasks',
          'deep_clean_tasks',
          'inspections_approved',
          'inspections_rejected',
        ],
        rows,
        totals: { date: 'total', ...total },
      },
    );
  }

  async guests(propertyId: string, from: string, to: string): Promise<ReportResult> {
    requireAll(REPORT_PERMISSIONS.guests, propertyId);
    validateRange(from, to);
    const frame = await this.frame(propertyId);
    const { stays, profiles, earlier } = await this.tx(async (tx) => {
      const orgId = tx.context.tenant.organizationId;
      const stays = await tx.db
        .selectFrom('app.rpt_stay')
        .selectAll()
        .where('organization_id', '=', orgId)
        .where('property_id', '=', propertyId)
        .where('arrival', '>=', from)
        .where('arrival', '<=', to)
        .limit(ROW_LIMIT)
        .execute();
      const profiles = await tx.db
        .selectFrom('app.rpt_guest_event')
        .select('occurred_at')
        .where('organization_id', '=', orgId)
        .where('occurred_at', '>=', new Date(`${addDays(from, -LAG_DAYS)}T00:00:00Z`))
        .where('occurred_at', '<', new Date(`${addDays(to, LAG_DAYS)}T00:00:00Z`))
        .limit(ROW_LIMIT)
        .execute();
      const guestIds = [...new Set(stays.map((s) => s.guest_id))];
      const earlier =
        guestIds.length === 0
          ? []
          : await tx.db
              .selectFrom('app.rpt_stay')
              .select(['guest_id', 'arrival'])
              .where('organization_id', '=', orgId)
              .where('property_id', '=', propertyId)
              .where('guest_id', 'in', guestIds.slice(0, 5000))
              .where('arrival', '<', to)
              .where('status', 'in', ['in_house', 'checked_out'])
              .limit(ROW_LIMIT)
              .execute();
      return { stays, profiles, earlier };
    });
    const earliestStay = new Map<string, string>();
    for (const s of earlier) {
      const known = earliestStay.get(s.guest_id);
      if (known === undefined || s.arrival < known) earliestStay.set(s.guest_id, s.arrival);
    }
    const blank = () => ({
      reservations_arriving: 0,
      arrived: 0,
      cancelled: 0,
      no_show: 0,
      repeat_guests: 0,
      new_profiles: 0,
    });
    const perDay = new Map(eachDay(from, to).map((d) => [d, blank()]));
    const repeatSeen = new Set<string>();
    for (const s of stays) {
      const day = perDay.get(s.arrival);
      if (day === undefined) continue;
      if (s.status === 'cancelled') day.cancelled += 1;
      else if (s.status === 'no_show') day.no_show += 1;
      else if (s.status === 'confirmed' || s.status === 'in_house' || s.status === 'checked_out') {
        day.reservations_arriving += 1;
        if (s.status !== 'confirmed') day.arrived += 1;
        const first = earliestStay.get(s.guest_id);
        const key = `${s.arrival}|${s.guest_id}`;
        if (first !== undefined && first < s.arrival && !repeatSeen.has(key)) {
          repeatSeen.add(key);
          day.repeat_guests += 1;
        }
      }
    }
    for (const p of profiles) {
      const day = perDay.get(frame.dayOf(p.occurred_at));
      if (day !== undefined) day.new_profiles += 1;
    }
    const total = blank();
    const rows = [...perDay].map(([date, v]) => {
      for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += v[key];
      return { date, ...v };
    });
    return this.result(
      'guests',
      propertyId,
      from,
      to,
      frame,
      latest(stays.map((s) => s.updated_at)),
      {
        kpis: {},
        currency: null,
        warnings: [
          'new_profiles counts guest profiles created anywhere in the organization (profiles are organization-wide)',
          'repeat_guests uses only stays seen by the read model',
        ],
        columns: [
          'date',
          'reservations_arriving',
          'arrived',
          'cancelled',
          'no_show',
          'repeat_guests',
          'new_profiles',
        ],
        rows,
        totals: { date: 'total', ...total },
      },
    );
  }

  /** The property dashboard for the property's current business date. */
  async dashboard(propertyId: string): Promise<DashboardView> {
    const frame = await this.frame(propertyId);
    const today = frame.today;
    const omitted: string[] = [];
    const sections: {
      -readonly [K in keyof DashboardView['sections']]: DashboardView['sections'][K];
    } = {};
    let asOf: string | null = null;
    const note = (value: string | null) => {
      if (value !== null && (asOf === null || value > asOf)) asOf = value;
    };

    const canStays = can('reservation:read', propertyId);
    const canRooms = can('inventory:room:read', propertyId);
    const canFolio = can('folio:read', propertyId);

    if (canStays) {
      const stays = await this.tx((tx) =>
        tx.db
          .selectFrom('app.rpt_stay')
          .select(['arrival', 'departure', 'status', 'updated_at'])
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('property_id', '=', propertyId)
          .where('departure', '>=', today)
          .where('arrival', '<=', today)
          .where('status', 'in', ['confirmed', 'in_house', 'checked_out'])
          .limit(ROW_LIMIT)
          .execute(),
      );
      note(latest(stays.map((s) => s.updated_at)));
      sections.stays = {
        arrivals: stays.filter((s) => s.arrival === today).length,
        departures: stays.filter(
          (s) => s.departure === today && (s.status === 'in_house' || s.status === 'checked_out'),
        ).length,
        in_house: stays.filter((s) => s.status === 'in_house').length,
      };
    } else omitted.push('stays');

    if (canStays && canRooms) {
      const occ = await this.occupancyDays(propertyId, today, today, frame, canFolio);
      note(occ.asOf);
      const day = occ.days[0];
      if (day !== undefined) {
        sections.occupancy = {
          rooms_available: day.available,
          rooms_occupied: day.occupied,
          occupancy_pct: percent(day.occupied, day.available),
        };
        if (canFolio)
          sections.revenue = {
            currency: occ.currency,
            room_revenue: fromScaled(day.roomRevenue),
            total_revenue: '0.00',
            adr: money(divide(day.roomRevenue, BigInt(day.occupied) * SCALE)),
            revpar: money(divide(day.roomRevenue, BigInt(day.available) * SCALE)),
          };
      }
    } else omitted.push('occupancy');

    if (canFolio) {
      const { postings, asOf: postingAsOf } = await this.postings(propertyId, today, today);
      note(postingAsOf);
      const totals = new Map<string, bigint>();
      for (const p of postings) totals.set(p.currency, (totals.get(p.currency) ?? 0n) + p.amount);
      const { currency } = primaryCurrency(totals);
      const total = postings
        .filter((p) => p.currency === currency)
        .reduce((n, p) => n + p.amount, 0n);
      const base = sections.revenue;
      sections.revenue = {
        currency: base?.currency ?? currency,
        room_revenue:
          base?.room_revenue ??
          fromScaled(
            postings
              .filter((p) => p.currency === currency && p.bucket === 'room')
              .reduce((n, p) => n + p.amount, 0n),
          ),
        total_revenue: fromScaled(total),
        adr: base?.adr ?? null,
        revpar: base?.revpar ?? null,
      };
    } else omitted.push('revenue');

    if (can('payment:read', propertyId)) {
      const report = await this.payments(propertyId, today, today);
      note(report.data_as_of);
      sections.payments = {
        currency: report.currency,
        captured: String(report.totals.captured ?? '0.00'),
        refunded: String(report.totals.refunded ?? '0.00'),
        net: String(report.totals.net ?? '0.00'),
      };
    } else omitted.push('payments');

    if (can('housekeeping:read', propertyId)) {
      const board = await this.housekeeping.board(propertyId, today);
      const report = await this.housekeepingReport(propertyId, today, today);
      note(report.data_as_of);
      sections.housekeeping = {
        rooms_dirty: board.statuses.filter((s) => s.status === 'dirty').length,
        open_tasks: board.tasks.filter((t) => t.status === 'open' || t.status === 'in_progress')
          .length,
        tasks_completed_today: Number(report.totals.tasks_completed ?? 0),
      };
    } else omitted.push('housekeeping');

    return {
      property_id: propertyId,
      business_date: today,
      time_zone: frame.zone,
      generated_at: new Date().toISOString(),
      data_as_of: asOf,
      sections,
      omitted,
    };
  }

  // ---------------------------------------------------------------- saved (custom) reports

  async createDefinition(
    propertyId: string,
    input: {
      name: string;
      report: ReportName;
      period_days: number;
      period_end: 'today' | 'yesterday';
    },
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('report:definition:manage', { propertyId });
    requireAll(REPORT_PERMISSIONS[input.report], propertyId);
    return this.tx((tx) =>
      this.idempotency.run(tx, REPORTS_MANIFEST, request, async () => {
        const row = await tx.db
          .insertInto('app.rpt_definition')
          .values({
            id: uuidv7(),
            organization_id: tx.context.tenant.organizationId,
            property_id: propertyId,
            name: input.name,
            report: input.report,
            period_days: input.period_days,
            period_end: input.period_end,
            archived_at: null,
            created_by: tx.context.actor.id,
            updated_by: tx.context.actor.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow()
          .catch((error: unknown) => {
            if (isUniqueViolation(error))
              throw new StateConflictError('reports.definition_name_taken');
            throw error;
          });
        await this.audit(tx, row, 'report.definition.created', {
          name: { after: row.name },
          report: { after: row.report },
          period_days: { after: row.period_days },
          period_end: { after: row.period_end },
        });
        return { status: 201, headers: {}, body: definitionView(row) };
      }),
    );
  }

  /** Definitions of reports the caller may read. */
  async listDefinitions(propertyId: string, includeArchived: boolean): Promise<DefinitionView[]> {
    const rows = await this.tx((tx) => {
      let q = tx.db
        .selectFrom('app.rpt_definition')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId);
      if (!includeArchived) q = q.where('archived_at', 'is', null);
      return q.orderBy('name').limit(500).execute();
    });
    return rows
      .filter((r) => REPORT_PERMISSIONS[r.report].every((p) => can(p, propertyId)))
      .map(definitionView);
  }

  async archiveDefinition(
    propertyId: string,
    id: string,
    expectedVersion: number,
  ): Promise<DefinitionView> {
    requirePermission('report:definition:manage', { propertyId });
    return this.tx(async (tx) => {
      const row = await this.loadDefinition(tx, propertyId, id, true);
      if (row.archived_at !== null) throw new StateConflictError('reports.definition_archived');
      if (row.version !== expectedVersion) throw new VersionConflictError();
      const updated = await tx.db
        .updateTable('app.rpt_definition')
        .set({
          archived_at: new Date(),
          version: row.version + 1,
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        })
        .where('organization_id', '=', row.organization_id)
        .where('id', '=', row.id)
        .where('version', '=', expectedVersion)
        .returningAll()
        .executeTakeFirst();
      if (updated === undefined) throw new VersionConflictError();
      await this.audit(tx, updated, 'report.definition.archived', {
        archived_at: { before: null, after: updated.archived_at?.toISOString() },
      });
      return definitionView(updated);
    });
  }

  async runDefinition(propertyId: string, id: string): Promise<ReportResult> {
    const row = await this.tx((tx) => this.loadDefinition(tx, propertyId, id, false));
    if (row.archived_at !== null) throw new StateConflictError('reports.definition_archived');
    requireAll(REPORT_PERMISSIONS[row.report], propertyId);
    const { today } = await this.frame(propertyId);
    const to = row.period_end === 'today' ? today : addDays(today, -1);
    const from = addDays(to, -(row.period_days - 1));
    return this.run(row.report, propertyId, from, to);
  }

  /** Runs a standard report by name (the HTTP route and saved definitions share it). */
  run(report: ReportName, propertyId: string, from: string, to: string): Promise<ReportResult> {
    switch (report) {
      case 'occupancy':
        return this.occupancy(propertyId, from, to);
      case 'revenue':
        return this.revenue(propertyId, from, to);
      case 'payments':
        return this.payments(propertyId, from, to);
      case 'housekeeping':
        return this.housekeepingReport(propertyId, from, to);
      case 'guests':
        return this.guests(propertyId, from, to);
    }
  }

  // ---------------------------------------------------------------- internals

  private async frame(propertyId: string): Promise<Frame> {
    const zone = (await this.configuration.resolve(propertyId)).settings[TIME_ZONE.key]?.value;
    const now = Date.now();
    return {
      zone: typeof zone === 'string' ? zone : 'UTC',
      today: await this.reservations.propertyToday(propertyId),
      dayOf: await this.reservations.dateResolver(
        propertyId,
        new Date(now - 400 * 86_400_000),
        new Date(now + 86_400_000),
      ),
    };
  }

  private result(
    report: ReportResult['report'],
    propertyId: string,
    from: string,
    to: string,
    frame: Frame,
    dataAsOf: string | null,
    body: {
      kpis: Record<string, number>;
      currency: string | null;
      warnings: readonly string[];
      columns: readonly string[];
      rows: readonly Record<string, ReportCell>[];
      totals: Record<string, ReportCell>;
    },
  ): ReportResult {
    return {
      report,
      property_id: propertyId,
      from,
      to,
      time_zone: frame.zone,
      generated_at: new Date().toISOString(),
      data_as_of: dataAsOf,
      kpi_versions: body.kpis,
      currency: body.currency,
      warnings: body.warnings,
      columns: body.columns,
      rows: body.rows,
      totals: body.totals,
    };
  }

  private async postings(
    propertyId: string,
    from: string,
    to: string,
  ): Promise<{
    postings: {
      date: string;
      bucket: 'room' | 'charge' | 'allowance';
      currency: string;
      amount: bigint;
    }[];
    asOf: string | null;
  }> {
    const { rows, asOf } = await this.tx(async (tx) => ({
      asOf: await tx.db
        .selectFrom('app.rpt_posting')
        .select((eb) => eb.fn.max<Date | null>('recorded_at').as('latest'))
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .executeTakeFirst(),
      rows: await tx.db
        .selectFrom('app.rpt_posting')
        .select((eb) => [
          'business_date',
          'bucket',
          'currency',
          eb.fn.sum<string>('amount').as('amount'),
        ])
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('business_date', '>=', from)
        .where('business_date', '<=', to)
        .groupBy(['business_date', 'bucket', 'currency'])
        .limit(ROW_LIMIT)
        .execute(),
    }));
    return {
      postings: rows.map((r) => ({
        date: r.business_date,
        bucket: r.bucket,
        currency: r.currency.trim(),
        amount: toScaled(String(r.amount)),
      })),
      asOf: asOf?.latest?.toISOString() ?? null,
    };
  }

  /** Per night: rooms available, rooms occupied and room revenue (see the KPI definitions). */
  private async occupancyDays(
    propertyId: string,
    from: string,
    to: string,
    frame: Frame,
    withRevenue = true,
  ): Promise<{
    days: OccupancyDay[];
    currency: string | null;
    warnings: string[];
    asOf: string | null;
  }> {
    const rooms = (await this.inventory.listRooms(propertyId, null)).filter(
      (r) => r.status === 'active',
    ).length;
    const stays = await this.tx((tx) =>
      tx.db
        .selectFrom('app.rpt_stay')
        .select(['arrival', 'departure', 'status', 'checked_out_on', 'updated_at'])
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('status', 'in', ['in_house', 'checked_out'])
        .where('arrival', '<=', to)
        .where('departure', '>', from)
        .limit(ROW_LIMIT)
        .execute(),
    );
    const { postings } = withRevenue ? await this.postings(propertyId, from, to) : { postings: [] };
    const currencyTotals = new Map<string, bigint>();
    for (const p of postings.filter((x) => x.bucket === 'room'))
      currencyTotals.set(p.currency, (currencyTotals.get(p.currency) ?? 0n) + p.amount);
    const { currency, warnings } = primaryCurrency(currencyTotals);
    const days = eachDay(from, to).map((date) => {
      const occupied = stays.filter((s) => occupies(s, date, frame.today)).length;
      const roomRevenue = postings
        .filter((p) => p.date === date && p.bucket === 'room' && p.currency === currency)
        .reduce((n, p) => n + p.amount, 0n);
      return { date, available: rooms, occupied, roomRevenue };
    });
    return { days, currency, warnings, asOf: latest(stays.map((s) => s.updated_at)) };
  }

  private async loadDefinition(
    tx: Tx,
    propertyId: string,
    id: string,
    lock: boolean,
  ): Promise<DefinitionRow> {
    let q = tx.db
      .selectFrom('app.rpt_definition')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('id', '=', id);
    if (lock) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (row === undefined) throw new NotFoundError();
    return row;
  }

  private audit(
    tx: Tx,
    row: DefinitionRow,
    action: string,
    changes: Record<string, { before?: unknown; after?: unknown }>,
  ) {
    return appendAudit(tx, REPORTS_MANIFEST, {
      table: 'app.rpt_definition',
      action,
      entityType: 'report_definition',
      entityId: row.id,
      entityVersion: row.version,
      propertyId: row.property_id,
      changes,
    });
  }

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction<ReportsTables, T>(REPORTS_MANIFEST, work);
  }
}

/** The F1 rule for room nights: charges post per night from arrival to the day before departure. */
function occupies(
  stay: { arrival: string; departure: string; status: string; checked_out_on: string | null },
  date: string,
  today: string,
): boolean {
  if (date < stay.arrival || date >= stay.departure) return false;
  if (stay.status === 'in_house') return date <= today;
  const out = stay.checked_out_on ?? stay.departure;
  return date === stay.arrival || date < out;
}

function latest(dates: readonly Date[]): string | null {
  let best: Date | null = null;
  for (const d of dates) if (best === null || d > best) best = d;
  return best === null ? null : best.toISOString();
}

function definitionView(row: DefinitionRow): DefinitionView {
  return {
    id: row.id,
    name: row.name,
    report: row.report,
    period_days: row.period_days,
    period_end: row.period_end,
    archived: row.archived_at !== null,
    version: row.version,
    created_at: row.created_at.toISOString(),
  };
}
