import { useEffect, useState } from 'react';
import { ApiError, apiFetch } from '../api/client';
import type { Dashboard } from './ReportsPanel';

/**
 * Operations dashboard: today's figures from the M9 property dashboard and the front desk's work
 * list (arrivals and departures). Every value comes from the API; a section the signed-in user may
 * not read is omitted by the API and named here, never filled in.
 */
interface Props {
  readonly baseUrl: string;
  readonly token: string;
  readonly organizationId: string;
  readonly propertyId: string;
  readonly businessDate: string;
  readonly go: (tab: 'desk' | 'reservations' | 'new' | 'housekeeping' | 'reports') => void;
}
interface Stay {
  readonly reservation_id: string;
  readonly confirmation_code: string;
  readonly status: string;
  readonly guest: { display_name: string } | null;
  readonly room: { number: string } | null;
  readonly room_type: { name: string } | null;
}

const money = (value: string | null, currency: string | null) =>
  value === null
    ? '—'
    : `${currency ?? ''} ${Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.trim();

const describe = (e: unknown) =>
  e instanceof ApiError ? `${e.code} (${e.status})` : 'The API could not be reached.';

function StayList(props: {
  readonly title: string;
  readonly rows: readonly Stay[] | null;
  readonly empty: string;
  readonly action: () => void;
}) {
  return (
    <section className="panel" aria-label={props.title}>
      <div className="page-header">
        <h2>{props.title}</h2>
        <button type="button" className="secondary" onClick={props.action}>
          Open front desk
        </button>
      </div>
      {props.rows === null ? (
        <p className="muted">Loading…</p>
      ) : props.rows.length === 0 ? (
        <p className="muted">{props.empty}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Guest</th>
              <th>Room</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {props.rows.slice(0, 6).map((r) => (
              <tr key={r.reservation_id}>
                <td>
                  {r.guest?.display_name ?? '—'}
                  <div className="muted">{r.confirmation_code}</div>
                </td>
                <td>{r.room?.number ?? r.room_type?.name ?? '—'}</td>
                <td>
                  <span className={`badge badge--${r.status}`}>{r.status.replace('_', ' ')}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {props.rows !== null && props.rows.length > 6 && (
        <p className="muted">{props.rows.length - 6} more on the front desk.</p>
      )}
    </section>
  );
}

export function DashboardPanel(props: Props) {
  const prefix = `/v1/organizations/${props.organizationId}/properties/${props.propertyId}`;
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [arrivals, setArrivals] = useState<readonly Stay[] | null>(null);
  const [departures, setDepartures] = useState<readonly Stay[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const auth = { token: props.token };
    apiFetch<Dashboard>(props.baseUrl, `${prefix}/dashboards/property`, auth)
      .then(setDashboard)
      .catch((e: unknown) => setError(describe(e)));
    apiFetch<{ data: Stay[] }>(props.baseUrl, `${prefix}/front-desk/arrivals`, auth)
      .then((r) => setArrivals(r.data))
      .catch(() => setArrivals([]));
    apiFetch<{ data: Stay[] }>(props.baseUrl, `${prefix}/front-desk/departures`, auth)
      .then((r) => setDepartures(r.data))
      .catch(() => setDepartures([]));
  }, [props.baseUrl, props.token, prefix]);

  const s = dashboard?.sections;
  const pct = Math.min(100, Math.max(0, Number(s?.occupancy?.occupancy_pct ?? 0)));
  return (
    <div className="stack">
      <div className="page-header">
        <h2>Today at the property</h2>
        <div className="quick">
          <button type="button" onClick={() => props.go('new')}>
            Book a stay
          </button>
        </div>
      </div>
      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {dashboard === null ? (
        error === null && <p className="muted">Loading…</p>
      ) : (
        <>
          <dl className="metrics" aria-label="Today's figures">
            {s?.occupancy !== undefined && (
              <div>
                <dt>Occupancy</dt>
                <dd>
                  {s.occupancy.occupancy_pct === null ? '—' : `${s.occupancy.occupancy_pct}%`}
                  <small>
                    {s.occupancy.rooms_occupied} of {s.occupancy.rooms_available} rooms
                  </small>
                </dd>
                <div className="meter" aria-hidden="true">
                  <span style={{ width: `${pct}%` }} />
                </div>
              </div>
            )}
            {s?.stays !== undefined && (
              <>
                <div>
                  <dt>Arrivals</dt>
                  <dd>{s.stays.arrivals}</dd>
                </div>
                <div>
                  <dt>Departures</dt>
                  <dd>{s.stays.departures}</dd>
                </div>
                <div>
                  <dt>In house</dt>
                  <dd>{s.stays.in_house}</dd>
                </div>
              </>
            )}
            {s?.revenue !== undefined && (
              <>
                <div>
                  <dt>Room revenue</dt>
                  <dd>
                    {money(s.revenue.room_revenue, s.revenue.currency)}
                    <small>ADR {money(s.revenue.adr, s.revenue.currency)}</small>
                  </dd>
                </div>
                <div>
                  <dt>RevPAR</dt>
                  <dd>{money(s.revenue.revpar, s.revenue.currency)}</dd>
                </div>
              </>
            )}
            {s?.payments !== undefined && (
              <div>
                <dt>Payments, net</dt>
                <dd>
                  {money(s.payments.net, s.payments.currency)}
                  <small>{money(s.payments.refunded, s.payments.currency)} refunded</small>
                </dd>
              </div>
            )}
            {s?.housekeeping !== undefined && (
              <div>
                <dt>Dirty rooms</dt>
                <dd>
                  {s.housekeeping.rooms_dirty}
                  <small>
                    {s.housekeeping.open_tasks} open tasks, {s.housekeeping.tasks_completed_today}{' '}
                    done today
                  </small>
                </dd>
              </div>
            )}
          </dl>
          {dashboard.omitted.length > 0 && (
            <p className="muted">Not shown (no access): {dashboard.omitted.join(', ')}.</p>
          )}
        </>
      )}
      <div className="dash-grid">
        <StayList
          title="Arrivals"
          rows={arrivals}
          empty="No arrivals today."
          action={() => props.go('desk')}
        />
        <StayList
          title="Departures"
          rows={departures}
          empty="No departures today."
          action={() => props.go('desk')}
        />
      </div>
    </div>
  );
}
