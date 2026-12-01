import { definePermissions } from '../../iam/public/permissions.js';

/**
 * M9 public interface (F-15). Reading a report needs the permissions of the data it covers (module
 * map M9: no back door to guest or financial data), so there is no separate "read reports"
 * permission. Only managing saved definitions and the consumer identity have M9 permissions.
 */
export const REPORTS_PERMISSIONS = definePermissions([
  {
    code: 'report:definition:manage',
    description: 'Create and archive saved report definitions (M9 custom reports)',
    scopes: ['organization', 'property'],
  },
  {
    code: 'report:model:build',
    description: 'Held by the M9 consumer identities that fill the read models from events',
    scopes: ['organization'],
    assignable: false,
  },
]);

export interface KpiDefinition {
  readonly code: string;
  readonly name: string;
  /** Bumped whenever the formula changes, so a number can always be traced to its definition. */
  readonly version: number;
  readonly unit: 'count' | 'percent' | 'amount';
  readonly definition: string;
  /** The modules whose data the KPI is computed from. */
  readonly sources: readonly string[];
}

/** KPI catalogue (MM-10): M9 owns the definitions; source modules own the facts. */
export const KPI_CATALOGUE: readonly KpiDefinition[] = [
  {
    code: 'rooms_available',
    name: 'Rooms available',
    version: 1,
    unit: 'count',
    definition:
      'Active rooms of the property per night. Uses the rooms active when the report is run for every night of the period (room history is not kept by M9); rooms out of order are not deducted until maintenance exists.',
    sources: ['B1'],
  },
  {
    code: 'rooms_occupied',
    name: 'Rooms occupied',
    version: 1,
    unit: 'count',
    definition:
      'Rooms with a stay in house that night, counted as folio room charges are posted: every night from arrival up to departure (up to the check-out date for an early check-out); a stay checked out on its arrival day counts that night.',
    sources: ['B2'],
  },
  {
    code: 'occupancy_pct',
    name: 'Occupancy',
    version: 1,
    unit: 'percent',
    definition: 'Rooms occupied divided by rooms available, as a percentage with two decimals.',
    sources: ['B1', 'B2'],
  },
  {
    code: 'room_revenue',
    name: 'Room revenue',
    version: 1,
    unit: 'amount',
    definition:
      'Room charges posted to folios on the business date, net of their reversals, before tax (tax calculation arrives with F6).',
    sources: ['F1'],
  },
  {
    code: 'adr',
    name: 'Average daily rate (ADR)',
    version: 1,
    unit: 'amount',
    definition: 'Room revenue divided by rooms occupied; empty when no room was occupied.',
    sources: ['B2', 'F1'],
  },
  {
    code: 'revpar',
    name: 'Revenue per available room (RevPAR)',
    version: 1,
    unit: 'amount',
    definition: 'Room revenue divided by rooms available.',
    sources: ['B1', 'F1'],
  },
  {
    code: 'total_revenue',
    name: 'Total revenue',
    version: 1,
    unit: 'amount',
    definition:
      'Room charges, other charges and allowances (negative) posted on the business date, net of reversals, before tax.',
    sources: ['F1'],
  },
  {
    code: 'payments_net',
    name: 'Net payments',
    version: 1,
    unit: 'amount',
    definition:
      'Payments captured minus refunds, by the day the event occurred in the property time zone.',
    sources: ['M5'],
  },
  {
    code: 'tasks_completed',
    name: 'Housekeeping tasks completed',
    version: 1,
    unit: 'count',
    definition:
      'Housekeeping tasks completed by the day they were completed in the property time zone.',
    sources: ['O2'],
  },
];

export type ReportCell = string | number | null;

/** The one shape every report returns, so tables, exports and saved reports share it. */
export interface ReportResult {
  readonly report: 'occupancy' | 'revenue' | 'payments' | 'housekeeping' | 'guests';
  readonly property_id: string;
  readonly from: string;
  readonly to: string;
  readonly time_zone: string;
  readonly generated_at: string;
  /** Latest source event applied to the read models used, or null if there is none yet. */
  readonly data_as_of: string | null;
  /** KPI code to the version of its definition used for this result. */
  readonly kpi_versions: Readonly<Record<string, number>>;
  readonly currency: string | null;
  /** Conditions that change how the numbers should be read (for example mixed currencies). */
  readonly warnings: readonly string[];
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<string, ReportCell>>[];
  readonly totals: Readonly<Record<string, ReportCell>>;
}

export interface DefinitionView {
  readonly id: string;
  readonly name: string;
  readonly report: ReportResult['report'];
  readonly period_days: number;
  readonly period_end: 'today' | 'yesterday';
  readonly archived: boolean;
  readonly version: number;
  readonly created_at: string;
}

export interface DashboardView {
  readonly property_id: string;
  readonly business_date: string;
  readonly time_zone: string;
  readonly generated_at: string;
  readonly data_as_of: string | null;
  /** A section is absent when the caller lacks the permission of the data behind it. */
  readonly sections: {
    readonly stays?: { arrivals: number; departures: number; in_house: number };
    readonly occupancy?: {
      rooms_available: number;
      rooms_occupied: number;
      occupancy_pct: string | null;
    };
    readonly revenue?: {
      currency: string | null;
      room_revenue: string;
      total_revenue: string;
      adr: string | null;
      revpar: string | null;
    };
    readonly payments?: {
      currency: string | null;
      captured: string;
      refunded: string;
      net: string;
    };
    readonly housekeeping?: {
      rooms_dirty: number;
      open_tasks: number;
      tasks_completed_today: number;
    };
  };
  readonly omitted: readonly string[];
}
