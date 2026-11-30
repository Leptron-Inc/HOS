import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, apiFetch } from '../api/client';

/**
 * Reports (M9): today's dashboard, the standard reports with a period and CSV download, and saved
 * reports. Every figure comes from the API; a section or report the signed-in user may not read is
 * shown as unavailable, never filled in. Reports are read models built from events: the time they
 * are current to is shown with each result.
 */
interface Props {
  readonly baseUrl: string;
  readonly token: string;
  readonly organizationId: string;
  readonly propertyId: string;
  readonly businessDate: string;
}
type ReportName = 'occupancy' | 'revenue' | 'payments' | 'housekeeping' | 'guests';
type Cell = string | number | null;
interface Report {
  readonly report: ReportName;
  readonly from: string;
  readonly to: string;
  readonly currency: string | null;
  readonly warnings: readonly string[];
  readonly data_as_of: string | null;
  readonly kpi_versions: Readonly<Record<string, number>>;
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<string, Cell>>[];
  readonly totals: Readonly<Record<string, Cell>>;
}
export interface Dashboard {
  readonly business_date: string;
  readonly data_as_of: string | null;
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
interface Definition {
  readonly id: string;
  readonly name: string;
  readonly report: ReportName;
  readonly period_days: number;
  readonly period_end: 'today' | 'yesterday';
  readonly version: number;
}
interface Kpi {
  readonly code: string;
  readonly name: string;
  readonly version: number;
  readonly definition: string;
}

const REPORTS: readonly (readonly [ReportName, string])[] = [
  ['occupancy', 'Occupancy, ADR and RevPAR'],
  ['revenue', 'Revenue'],
  ['payments', 'Payments'],
  ['housekeeping', 'Housekeeping'],
  ['guests', 'Guests'],
];
const describe = (e: unknown) =>
  e instanceof ApiError ? `${e.code} (${e.status})` : 'The API could not be reached.';
const heading = (column: string) => column.replaceAll('_', ' ');
const plusDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const amount = (value: string | null, currency: string | null) =>
  value === null
    ? '—'
    : `${currency ?? ''} ${Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.trim();
const asOf = (value: string | null) =>
  value === null ? 'no data received yet' : `current to ${new Date(value).toLocaleString()}`;

export function ReportsPanel(props: Props) {
  const prefix = `/v1/organizations/${props.organizationId}/properties/${props.propertyId}`;
  const auth = { token: props.token };
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [kpis, setKpis] = useState<readonly Kpi[]>([]);
  const [definitions, setDefinitions] = useState<readonly Definition[]>([]);
  const [name, setName] = useState<ReportName>('occupancy');
  const [from, setFrom] = useState(plusDays(props.businessDate, -6));
  const [to, setTo] = useState(props.businessDate);
  const [result, setResult] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [save, setSave] = useState({ name: '', days: '7' });

  const load = useCallback(() => {
    apiFetch<Dashboard>(props.baseUrl, `${prefix}/dashboards/property`, auth)
      .then(setDashboard)
      .catch((e: unknown) => setError(describe(e)));
    apiFetch<{ data: Kpi[] }>(props.baseUrl, `${prefix}/reports/kpis`, auth)
      .then((k) => setKpis(k.data))
      .catch(() => setKpis([]));
    apiFetch<{ data: Definition[] }>(props.baseUrl, `${prefix}/report-definitions`, auth)
      .then((d) => setDefinitions(d.data))
      .catch(() => setDefinitions([]));
  }, [props.baseUrl, props.token, prefix]);
  useEffect(load, [load]);

  const guarded = (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    work()
      .catch((e: unknown) => setError(describe(e)))
      .finally(() => setBusy(false));
  };
  const runReport = (event?: FormEvent) => {
    event?.preventDefault();
    guarded(async () =>
      setResult(
        await apiFetch<Report>(
          props.baseUrl,
          `${prefix}/reports/${name}?from=${from}&to=${to}`,
          auth,
        ),
      ),
    );
  };
  const runSaved = (id: string) =>
    guarded(async () =>
      setResult(
        await apiFetch<Report>(props.baseUrl, `${prefix}/report-definitions/${id}/run`, auth),
      ),
    );
  const download = () =>
    guarded(async () => {
      if (result === null) return;
      const response = await fetch(
        `${props.baseUrl}${prefix}/reports/${result.report}?from=${result.from}&to=${result.to}&format=csv`,
        { headers: { authorization: `Bearer ${props.token}` } },
      );
      if (!response.ok) throw new ApiError(response.status, 'export_failed');
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = `${result.report}-${result.from}-${result.to}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    });
  const saveCurrent = (event: FormEvent) => {
    event.preventDefault();
    guarded(async () => {
      await apiFetch(props.baseUrl, `${prefix}/report-definitions`, {
        ...auth,
        method: 'POST',
        body: {
          name: save.name,
          report: result?.report ?? name,
          period_days: Number(save.days),
          period_end: 'today',
        },
      });
      setSave({ name: '', days: '7' });
      load();
    });
  };
  const archive = (d: Definition) =>
    guarded(async () => {
      await apiFetch(props.baseUrl, `${prefix}/report-definitions/${d.id}/archive`, {
        ...auth,
        method: 'POST',
        ifMatch: d.version,
      });
      load();
    });

  const s = dashboard?.sections;
  return (
    <div className="stack">
      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <h2>Today{dashboard === null ? '' : `, ${dashboard.business_date}`}</h2>
      {dashboard === null ? (
        <p className="muted">Loading…</p>
      ) : (
        <>
          <dl className="metrics" aria-label="Property dashboard">
            {s?.occupancy !== undefined && (
              <div>
                <dt>Occupancy</dt>
                <dd>
                  {s.occupancy.occupancy_pct === null ? '—' : `${s.occupancy.occupancy_pct}%`}
                  <small>
                    {' '}
                    {s.occupancy.rooms_occupied} of {s.occupancy.rooms_available} rooms
                  </small>
                </dd>
              </div>
            )}
            {s?.stays !== undefined && (
              <div>
                <dt>Arrivals / departures / in house</dt>
                <dd>
                  {s.stays.arrivals} / {s.stays.departures} / {s.stays.in_house}
                </dd>
              </div>
            )}
            {s?.revenue !== undefined && (
              <>
                <div>
                  <dt>Room revenue</dt>
                  <dd>{amount(s.revenue.room_revenue, s.revenue.currency)}</dd>
                </div>
                <div>
                  <dt>Total revenue</dt>
                  <dd>{amount(s.revenue.total_revenue, s.revenue.currency)}</dd>
                </div>
                <div>
                  <dt>ADR</dt>
                  <dd>{amount(s.revenue.adr, s.revenue.currency)}</dd>
                </div>
                <div>
                  <dt>RevPAR</dt>
                  <dd>{amount(s.revenue.revpar, s.revenue.currency)}</dd>
                </div>
              </>
            )}
            {s?.payments !== undefined && (
              <div>
                <dt>Payments, net</dt>
                <dd>
                  {amount(s.payments.net, s.payments.currency)}
                  <small> {amount(s.payments.refunded, s.payments.currency)} refunded</small>
                </dd>
              </div>
            )}
            {s?.housekeeping !== undefined && (
              <div>
                <dt>Rooms dirty / open tasks / done today</dt>
                <dd>
                  {s.housekeeping.rooms_dirty} / {s.housekeeping.open_tasks} /{' '}
                  {s.housekeeping.tasks_completed_today}
                </dd>
              </div>
            )}
          </dl>
          <p className="muted">
            Figures are {asOf(dashboard.data_as_of)}.
            {dashboard.omitted.length > 0 &&
              ` Not shown (no access): ${dashboard.omitted.join(', ')}.`}
          </p>
        </>
      )}

      <h2>Reports</h2>
      <form className="filters" onSubmit={runReport}>
        <label className="field field--inline">
          Report
          <select value={name} onChange={(e) => setName(e.target.value as ReportName)}>
            {REPORTS.map(([key, text]) => (
              <option key={key} value={key}>
                {text}
              </option>
            ))}
          </select>
        </label>
        <label className="field field--inline">
          From
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="field field--inline">
          To
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <div className="actions">
          <button type="submit" disabled={busy}>
            Run report
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy || result === null}
            onClick={download}
          >
            Download CSV
          </button>
        </div>
      </form>

      {result !== null && (
        <>
          <h3>
            {REPORTS.find(([key]) => key === result.report)?.[1]}, {result.from} to {result.to}
            {result.currency !== null && ` (${result.currency})`}
          </h3>
          {result.warnings.map((w) => (
            <p key={w} className="muted">
              {w}
            </p>
          ))}
          <table aria-label="Report">
            <thead>
              <tr>
                {result.columns.map((c) => (
                  <th key={c}>{heading(c)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row, index) => (
                <tr key={index}>
                  {result.columns.map((c) => (
                    <td key={c}>{row[c] ?? '—'}</td>
                  ))}
                </tr>
              ))}
              <tr>
                {result.columns.map((c) => (
                  <th key={c} scope="row">
                    {result.totals[c] ?? ''}
                  </th>
                ))}
              </tr>
            </tbody>
          </table>
          <p className="muted">
            Data {asOf(result.data_as_of)}. Definitions used:{' '}
            {Object.entries(result.kpi_versions)
              .map(([code, version]) => `${heading(code)} v${version}`)
              .join(', ') || 'none'}
            .
          </p>
          <form className="filters" onSubmit={saveCurrent}>
            <label className="field field--inline">
              Save this report as
              <input
                required
                maxLength={100}
                value={save.name}
                onChange={(e) => setSave({ ...save, name: e.target.value })}
              />
            </label>
            <label className="field field--inline">
              Days, ending today
              <input
                type="number"
                min={1}
                max={366}
                value={save.days}
                onChange={(e) => setSave({ ...save, days: e.target.value })}
              />
            </label>
            <div className="actions">
              <button type="submit" className="secondary" disabled={busy}>
                Save
              </button>
            </div>
          </form>
        </>
      )}

      <h2>Saved reports</h2>
      {definitions.length === 0 ? (
        <p className="muted">No saved reports.</p>
      ) : (
        <table aria-label="Saved reports">
          <thead>
            <tr>
              <th>Name</th>
              <th>Report</th>
              <th>Period</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {definitions.map((d) => (
              <tr key={d.id}>
                <td>{d.name}</td>
                <td>{REPORTS.find(([key]) => key === d.report)?.[1]}</td>
                <td>
                  last {d.period_days} days, ending {d.period_end}
                </td>
                <td className="actions">
                  <button type="button" disabled={busy} onClick={() => runSaved(d.id)}>
                    Run
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={() => archive(d)}
                  >
                    Archive
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h2>Definitions</h2>
      <ul className="muted">
        {kpis.map((k) => (
          <li key={k.code}>
            <strong>{k.name}</strong> (v{k.version}): {k.definition}
          </li>
        ))}
      </ul>
    </div>
  );
}
