import { useCallback, useEffect, useState } from 'react';
import { ApiError, apiFetch } from '../api/client';

/**
 * Night audit (O1; TQ-04): the business date the hotel is trading on, the pre-audit checklist, the
 * reconciliation of the day, and the close itself. The hotel closes its own day: the date never advances by
 * the clock, so it can wait for a late shift. Everything shown comes from the API; the close is a real,
 * audited, MFA-protected request, and its result, the snapshot, the audit runs (including failed ones with
 * their error) are read back from the API.
 */
interface Props {
  readonly baseUrl: string;
  readonly token: string;
  readonly organizationId: string;
  readonly propertyId: string;
  /** Opens a reservation (to check a late arrival in, or to look at an overdue departure). */
  readonly open: (reservationId: string) => void;
  /** Called after the business date changed, so the rest of the screen shows the new date. */
  readonly dateChanged: () => void;
}
interface Row {
  readonly reservation_id: string;
  readonly confirmation_code: string;
  readonly arrival: string;
  readonly departure: string;
  readonly guest: { display_name: string } | null;
  readonly room_type: { name: string } | null;
  readonly room: { number: string } | null;
  readonly balance: { currency: string; amount: string } | null;
}
interface Finding {
  readonly code: string;
  readonly severity: 'blocker' | 'warning' | 'info';
  readonly title: string;
  readonly detail: string;
  readonly count: number;
  readonly records: readonly { type: string; id: string; label: string }[];
  readonly resolution: string;
  readonly resolved_by: string;
  readonly overridable: boolean;
}
interface Reconciliation {
  readonly basis: 'live' | 'snapshot';
  readonly currencies: readonly {
    currency: string;
    room_revenue: string;
    other_charges: string;
    allowances: string;
    adjustments: string;
    net_revenue: string;
    payments_posted: string;
    refunds_posted: string;
  }[];
  readonly payments_received: readonly { currency: string; captured: string; refunded: string }[];
  readonly outstanding_balances: readonly { currency: string; amount: string; folios: number }[];
  readonly discrepancies: readonly {
    code: string;
    currency: string;
    expected: string;
    actual: string;
  }[];
  readonly taxes: { note: string };
  readonly outlet_revenue: { note: string };
}
interface Run {
  readonly id: string;
  readonly business_date: string;
  readonly attempt: number;
  readonly status: 'running' | 'completed' | 'failed';
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly error_code: string | null;
  readonly error_detail: string | null;
  readonly overrides: readonly { code: string; reason: string }[];
}
interface Status {
  readonly business_date: string;
  readonly calendar_date: string;
  readonly time_zone?: string;
  readonly mode: 'calendar' | 'business_day';
  readonly days_behind_calendar: number;
  readonly next_business_date: string;
  readonly can_close: boolean;
  readonly audit_state?:
    'ready' | 'needs_resolution' | 'running' | 'last_attempt_failed' | 'not_yet_due';
  readonly blockers: readonly string[];
  readonly exceptions?: readonly Finding[];
  readonly arrivals_pending: readonly Row[];
  readonly departures_overdue: readonly Row[];
  readonly in_house: number;
  readonly balances_open: number;
  readonly reconciliation?: Reconciliation;
  readonly last_run?: Run | null;
}
interface Day {
  readonly business_date: string;
  readonly status: 'open' | 'closed';
  readonly opened_at: string;
  readonly closed_at: string | null;
  readonly summary: {
    readonly no_shows_marked?: number;
    readonly arrivals?: number;
    readonly departures?: number;
    readonly in_house_after_close?: number;
    readonly postings?: readonly { currency: string; kind: string; amount: string }[];
    readonly payments?: readonly { currency: string; captured: string; refunded: string }[];
  } | null;
}
interface Closed {
  readonly run_id?: string;
  readonly closed_date: string;
  readonly next_business_date: string;
  readonly no_shows_marked: number;
  readonly snapshot_checksum?: string;
  readonly next_night_charges?: 'posted' | 'deferred';
}
interface Snapshot {
  readonly business_date: string;
  readonly checksum: string;
  readonly checksum_valid: boolean;
  readonly postings_unchanged: boolean;
}

const STATE_LABEL: Readonly<Record<string, string>> = {
  ready: 'Ready to close',
  needs_resolution: 'Needs resolution',
  running: 'Audit running',
  last_attempt_failed: 'Last attempt failed',
  not_yet_due: 'Not yet due',
};
const STATE_BADGE: Readonly<Record<string, string>> = {
  ready: 'active',
  needs_resolution: 'pending',
  running: 'pending',
  last_attempt_failed: 'failed',
  not_yet_due: 'checked_out',
};
const SEVERITY_BADGE: Readonly<Record<Finding['severity'], string>> = {
  blocker: 'failed',
  warning: 'pending',
  info: 'checked_in',
};
const RUN_BADGE: Readonly<Record<Run['status'], string>> = {
  completed: 'active',
  failed: 'failed',
  running: 'pending',
};
const MESSAGES: Readonly<Record<string, string>> = {
  'frontdesk.arrivals_pending':
    'Some arrivals are still waiting. Check them in, or tick the box to mark them no-shows.',
  'frontdesk.business_day_in_future':
    'This business date has not started on the calendar yet, so it cannot be closed.',
  'frontdesk.business_date_changed':
    'The business date has changed (someone closed it). The screen was reloaded.',
  'frontdesk.business_day_closed': 'This business day was already closed. The screen was reloaded.',
  'frontdesk.payment_postings_mismatch':
    'Payments captured do not match the folio postings yet. Wait a moment and check again, or close with a reason.',
  'frontdesk.refund_postings_mismatch':
    'Refunds do not match the folio postings yet. Wait a moment and check again, or close with a reason.',
  'frontdesk.in_house_without_room':
    'A guest is in house with no room assigned. Assign a room, or close with a reason.',
  'frontdesk.night_audit_in_progress':
    'Another night audit is running for this property. Try again when it finishes.',
  'frontdesk.freeze_lost':
    'The audit lost its hold on the day before it could close it (postings were allowed again), so nothing was closed. The business date has not changed. Try again.',
  'frontdesk.posting_not_quiet':
    'Postings were still in progress and did not finish in time, so the day was not closed. The business date has not changed. Try again in a moment.',
  'frontdesk.business_day_closing':
    'The business day is being closed: postings are paused for a moment. Try again shortly.',
  'frontdesk.night_audit_superseded':
    'This audit run was replaced by a newer attempt. The screen was reloaded.',
  'frontdesk.audit_step_failed':
    'The audit failed before the date advanced. The business date has not changed; the reason is in the audit history below. You can try again.',
  'iam.permission_denied': 'You do not have permission to close the business day.',
  'iam.mfa_required': 'Closing the business day needs a fresh multi-factor sign-in.',
  mfa_required: 'Closing the business day needs a fresh multi-factor sign-in.',
};
const describe = (e: unknown) =>
  e instanceof ApiError
    ? (MESSAGES[e.code] ?? `${e.code} (${e.status})`)
    : 'The API could not be reached.';
const money = (amount: string, currency: string) =>
  `${currency} ${Number(amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const sumKind = (day: Day, kinds: readonly string[]) => {
  const rows = (day.summary?.postings ?? []).filter((p) => kinds.includes(p.kind));
  if (rows.length === 0) return '—';
  return money(String(rows.reduce((n, r) => n + Number(r.amount), 0)), rows[0]?.currency ?? '');
};

function StayTable(props: {
  readonly label: string;
  readonly rows: readonly Row[];
  readonly open: (id: string) => void;
}) {
  return (
    <table aria-label={props.label}>
      <thead>
        <tr>
          <th>Guest</th>
          <th>Booking</th>
          <th>Stay</th>
          <th>Room</th>
          <th>Balance</th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((r) => (
          <tr key={r.reservation_id}>
            <td>{r.guest?.display_name ?? '—'}</td>
            <td>
              <button type="button" className="link" onClick={() => props.open(r.reservation_id)}>
                {r.confirmation_code}
              </button>
            </td>
            <td>
              {r.arrival} → {r.departure}
            </td>
            <td>{r.room?.number ?? r.room_type?.name ?? '—'}</td>
            <td>{r.balance === null ? '—' : money(r.balance.amount, r.balance.currency)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ReconciliationTable(props: { readonly data: Reconciliation; readonly date: string }) {
  const { data } = props;
  return (
    <>
      {data.currencies.length === 0 ? (
        <p className="muted">Nothing has been posted to {props.date} yet.</p>
      ) : (
        <table aria-label="Reconciliation">
          <thead>
            <tr>
              <th>Currency</th>
              <th>Room revenue</th>
              <th>Other charges</th>
              <th>Allowances</th>
              <th>Adjustments</th>
              <th>Net revenue</th>
              <th>Payments</th>
              <th>Refunds</th>
            </tr>
          </thead>
          <tbody>
            {data.currencies.map((c) => (
              <tr key={c.currency}>
                <td>{c.currency}</td>
                <td>{money(c.room_revenue, c.currency)}</td>
                <td>{money(c.other_charges, c.currency)}</td>
                <td>{money(c.allowances, c.currency)}</td>
                <td>{money(c.adjustments, c.currency)}</td>
                <td>{money(c.net_revenue, c.currency)}</td>
                <td>{money(c.payments_posted, c.currency)}</td>
                <td>{money(c.refunds_posted, c.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>
        Outstanding balances (in-house folios):{' '}
        {data.outstanding_balances.length === 0
          ? 'none'
          : data.outstanding_balances
              .map(
                (b) =>
                  `${money(b.amount, b.currency)} (${b.folios} folio${b.folios === 1 ? '' : 's'})`,
              )
              .join(', ')}
      </p>
      {data.discrepancies.length === 0 ? (
        <p className="muted">
          Payments and refunds recorded by the payment module match the folio postings.
        </p>
      ) : (
        <ul aria-label="Financial discrepancies">
          {data.discrepancies.map((d) => (
            <li key={`${d.code}-${d.currency}`} className="error">
              {d.code === 'payment_postings_mismatch' ? 'Payments' : 'Refunds'} {d.currency}:{' '}
              {money(d.expected, d.currency)} recorded, {money(d.actual, d.currency)} on the folios
            </li>
          ))}
        </ul>
      )}
      <p className="muted">
        {data.taxes.note} {data.outlet_revenue.note}
      </p>
    </>
  );
}

export function NightAuditPanel(props: Props) {
  const prefix = `/v1/organizations/${props.organizationId}/properties/${props.propertyId}/front-desk`;
  const auth = { token: props.token };
  const [status, setStatus] = useState<Status | null>(null);
  const [days, setDays] = useState<readonly Day[]>([]);
  const [runs, setRuns] = useState<readonly Run[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Closed | null>(null);
  const [markNoShows, setMarkNoShows] = useState(false);
  const [overrides, setOverrides] = useState<Readonly<Record<string, string | undefined>>>({});
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState<Snapshot | null>(null);

  const load = useCallback(async () => {
    try {
      const [s, d, r] = await Promise.all([
        apiFetch<Status>(props.baseUrl, `${prefix}/night-audit`, auth),
        apiFetch<{ data: Day[] }>(props.baseUrl, `${prefix}/night-audit/days`, auth),
        apiFetch<{ data: Run[] }>(props.baseUrl, `${prefix}/night-audit/runs`, auth).catch(() => ({
          data: [] as Run[],
        })),
      ]);
      setStatus(s);
      setDays(d.data);
      setRuns(r.data);
    } catch (e) {
      setError(describe(e));
    }
  }, [props.baseUrl, props.token, prefix]);
  useEffect(() => {
    void load();
  }, [load]);

  const close = async () => {
    if (status === null) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const r = await apiFetch<Closed>(props.baseUrl, `${prefix}/night-audit/close`, {
        ...auth,
        method: 'POST',
        body: {
          business_date: status.business_date,
          mark_no_shows: markNoShows,
          ...(Object.keys(overrides).length === 0
            ? {}
            : {
                overrides: Object.entries(overrides).flatMap(([code, reason]) =>
                  reason === undefined ? [] : [{ code, reason: reason.trim() }],
                ),
              }),
        },
      });
      setResult(r);
      setConfirm(false);
      setMarkNoShows(false);
      setOverrides({});
      props.dateChanged();
    } catch (e) {
      setError(
        e instanceof ApiError &&
          e.code === 'iam.permission_denied' &&
          Object.keys(overrides).length > 0
          ? 'You do not have permission to close over a blocking finding (the night audit override permission is needed).'
          : describe(e),
      );
    } finally {
      await load();
      setBusy(false);
    }
  };

  const verify = async (date: string) => {
    setError(null);
    try {
      setChecked(
        await apiFetch<Snapshot>(
          props.baseUrl,
          `${prefix}/night-audit/days/${date}/snapshot`,
          auth,
        ),
      );
    } catch (e) {
      setChecked(null);
      setError(describe(e));
    }
  };

  if (status === null)
    return error === null ? (
      <p className="muted">Loading…</p>
    ) : (
      <p className="error" role="alert">
        {error}
      </p>
    );

  const findings = status.exceptions ?? [];
  const blockers = findings.filter((f) => f.severity === 'blocker');
  const pending = status.arrivals_pending.length;
  const ahead = status.days_behind_calendar < 0;
  const behind = status.days_behind_calendar > 0;
  // A blocker is resolved by the no-show choice (arrivals) or by a stated reason (overridable ones).
  const unresolved = blockers.filter(
    (b) =>
      !(b.code === 'arrivals_pending' && markNoShows) &&
      !(b.overridable && (overrides[b.code] ?? '').trim().length >= 3),
  );
  const arrivalsUnresolved = pending > 0 && !markNoShows;
  const blocked = unresolved.length > 0 || arrivalsUnresolved;
  const toggleOverride = (code: string, on: boolean) =>
    setOverrides((o) => {
      const next = { ...o };
      if (on) next[code] = next[code] ?? '';
      else delete next[code];
      return next;
    });
  const closedDays = days.filter((d) => d.status === 'closed');

  return (
    <div className="stack">
      <div className="page-header">
        <h2>Night audit</h2>
      </div>
      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {result !== null && (
        <div className="notice" role="status">
          <p>
            Business day {result.closed_date} closed. The hotel is now trading on{' '}
            {result.next_business_date}.
            {result.no_shows_marked > 0 &&
              ` ${result.no_shows_marked} arrival${result.no_shows_marked === 1 ? '' : 's'} marked as no-show.`}
          </p>
          {result.snapshot_checksum !== undefined && (
            <p className="muted">
              Daily snapshot recorded (checksum {result.snapshot_checksum.slice(0, 12)}…).
            </p>
          )}
          {result.next_night_charges === 'deferred' && (
            <p>
              The date advanced, but the new night&apos;s room charges could not be posted just now;
              the posting job will post them.
            </p>
          )}
        </div>
      )}
      <dl className="metrics" aria-label="Business date">
        <div>
          <dt>Trading on (business date)</dt>
          <dd>{status.business_date}</dd>
        </div>
        <div>
          <dt>Calendar date</dt>
          <dd>
            {status.calendar_date}
            {status.time_zone !== undefined && (
              <small>Property time zone: {status.time_zone}</small>
            )}
            <small>
              {behind
                ? `${status.days_behind_calendar} day${status.days_behind_calendar === 1 ? '' : 's'} behind the calendar`
                : ahead
                  ? 'the business date is ahead of the calendar'
                  : 'same day'}
            </small>
          </dd>
        </div>
        {status.audit_state !== undefined && (
          <div>
            <dt>Audit status</dt>
            <dd>
              <span className={`badge badge--${STATE_BADGE[status.audit_state] ?? 'inactive'}`}>
                {STATE_LABEL[status.audit_state] ?? status.audit_state}
              </span>
            </dd>
          </div>
        )}
        <div>
          <dt>In house</dt>
          <dd>
            {status.in_house}
            <small>{status.balances_open} with an open balance</small>
          </dd>
        </div>
      </dl>
      {status.mode === 'calendar' && (
        <p className="muted">
          No business day has been closed yet, so this property follows the calendar date. Closing
          the first day makes the business date the hotel&apos;s own: it advances only when the day
          is closed here.
        </p>
      )}
      {status.last_run?.status === 'failed' && (
        <p className="error" role="alert">
          The last audit attempt for {status.last_run.business_date} failed (
          {status.last_run.error_code}): {status.last_run.error_detail}. The business date did not
          change. Nothing it had already posted will be posted twice when you try again.
        </p>
      )}

      <section className="panel" aria-labelledby="checklist-heading">
        <h2 id="checklist-heading">Before closing {status.business_date}</h2>
        {findings.length === 0 && pending === 0 && status.departures_overdue.length === 0 ? (
          <p className="muted">No exceptions: every pre-audit check passed.</p>
        ) : null}
        {findings.length > 0 && (
          <ul aria-label="Pre-audit findings" className="stack">
            {findings.map((f) => (
              <li key={f.code}>
                <span className={`badge badge--${SEVERITY_BADGE[f.severity]}`}>{f.severity}</span>{' '}
                <strong>
                  {f.title} ({f.count})
                </strong>
                <p>{f.detail}</p>
                <p className="muted">Resolution: {f.resolution}</p>
                {f.records.length > 0 && f.code !== 'arrivals_pending' && (
                  <ul>
                    {f.records.map((r) => (
                      <li key={`${r.type}-${r.id}`}>
                        {r.type === 'reservation' ? (
                          <button type="button" className="link" onClick={() => props.open(r.id)}>
                            {r.label}
                          </button>
                        ) : (
                          r.label
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {f.severity === 'blocker' && f.overridable && (
                  <div>
                    <label>
                      <input
                        type="checkbox"
                        checked={overrides[f.code] !== undefined}
                        onChange={(e) => toggleOverride(f.code, e.target.checked)}
                      />{' '}
                      Close over this finding ({f.title}); needs the override permission and a
                      reason
                    </label>
                    {overrides[f.code] !== undefined && (
                      <input
                        type="text"
                        aria-label={`Reason to close over ${f.title}`}
                        placeholder="Reason (recorded with the audit)"
                        value={overrides[f.code] ?? ''}
                        maxLength={500}
                        onChange={(e) => setOverrides((o) => ({ ...o, [f.code]: e.target.value }))}
                      />
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <h2>Arrivals still waiting ({pending})</h2>
        {pending === 0 ? (
          <p className="muted">Every arrival is checked in or dealt with.</p>
        ) : (
          <>
            <StayTable label="Arrivals waiting" rows={status.arrivals_pending} open={props.open} />
            <label>
              <input
                type="checkbox"
                checked={markNoShows}
                onChange={(e) => setMarkNoShows(e.target.checked)}
              />{' '}
              Mark these {pending} arrival{pending === 1 ? '' : 's'} as no-show when closing (their
              rooms and inventory are released)
            </label>
          </>
        )}
        <h2>Departures due or overdue ({status.departures_overdue.length})</h2>
        {status.departures_overdue.length === 0 ? (
          <p className="muted">Nobody is due out or past their departure date.</p>
        ) : (
          <StayTable
            label="Overdue departures"
            rows={status.departures_overdue}
            open={props.open}
          />
        )}
      </section>

      {status.reconciliation !== undefined && (
        <section className="panel" aria-labelledby="recon-heading">
          <h2 id="recon-heading">
            Reconciliation of {status.business_date}{' '}
            <small className="muted">(live: it can still change until the day is closed)</small>
          </h2>
          <ReconciliationTable data={status.reconciliation} date={status.business_date} />
        </section>
      )}

      <section className="panel" aria-labelledby="close-heading">
        <h2 id="close-heading">Close the business day</h2>
        <p>
          Closing {status.business_date} records the day&apos;s snapshot and opens{' '}
          {status.next_business_date}: guests in house are charged for the new night, later postings
          and payments are dated {status.next_business_date}. It cannot be undone.
        </p>
        {!status.can_close && (
          <p className="notice">
            {status.business_date} has not started on the calendar ({status.calendar_date}), so it
            cannot be closed yet.
          </p>
        )}
        <label>
          <input
            type="checkbox"
            checked={confirm}
            disabled={!status.can_close}
            onChange={(e) => setConfirm(e.target.checked)}
          />{' '}
          I have reviewed the checklist and want to close {status.business_date}
        </label>
        <div className="actions">
          <button
            type="button"
            disabled={busy || !confirm || !status.can_close || blocked}
            onClick={() => void close()}
          >
            Close business day {status.business_date}
          </button>
        </div>
        {blocked && (
          <p className="muted">
            {unresolved.filter((b) => b.code !== 'arrivals_pending').length > 0
              ? 'Resolve the blocking findings above, or close over them with a reason, to enable the close.'
              : 'Check the waiting arrivals in, or tick “Mark as no-show” above, to enable the close.'}
          </p>
        )}
      </section>

      <section className="panel" aria-labelledby="history-heading">
        <h2 id="history-heading">Closed days</h2>
        {closedDays.length === 0 ? (
          <p className="muted">No day has been closed yet.</p>
        ) : (
          <table aria-label="Closed days">
            <thead>
              <tr>
                <th>Business date</th>
                <th>Closed at</th>
                <th>Room charges</th>
                <th>Other charges</th>
                <th>Payments captured</th>
                <th>No-shows</th>
                <th>In house after</th>
                <th>Snapshot</th>
              </tr>
            </thead>
            <tbody>
              {closedDays.map((d) => (
                <tr key={d.business_date}>
                  <td>{d.business_date}</td>
                  <td>{d.closed_at === null ? '—' : new Date(d.closed_at).toLocaleString()}</td>
                  <td>{sumKind(d, ['room_charge'])}</td>
                  <td>{sumKind(d, ['charge'])}</td>
                  <td>
                    {d.summary?.payments?.[0] === undefined
                      ? '—'
                      : money(d.summary.payments[0].captured, d.summary.payments[0].currency)}
                  </td>
                  <td>{d.summary?.no_shows_marked ?? '—'}</td>
                  <td>{d.summary?.in_house_after_close ?? '—'}</td>
                  <td>
                    <button
                      type="button"
                      className="link"
                      onClick={() => void verify(d.business_date)}
                    >
                      Verify {d.business_date}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {checked !== null && (
          <p role="status">
            Snapshot {checked.business_date}:{' '}
            {checked.checksum_valid
              ? 'the stored figures match their checksum (not altered).'
              : 'THE STORED FIGURES DO NOT MATCH THEIR CHECKSUM.'}{' '}
            {checked.postings_unchanged
              ? 'The postings of that date are unchanged since the close.'
              : 'Postings were added to that date after the close (authorized corrections, in the audit trail).'}
          </p>
        )}
      </section>

      <section className="panel" aria-labelledby="runs-heading">
        <h2 id="runs-heading">Audit runs</h2>
        {runs.length === 0 ? (
          <p className="muted">No audit has been run yet.</p>
        ) : (
          <table aria-label="Audit runs">
            <thead>
              <tr>
                <th>Business date</th>
                <th>Attempt</th>
                <th>Status</th>
                <th>Started</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td>{r.business_date}</td>
                  <td>{r.attempt}</td>
                  <td>
                    <span className={`badge badge--${RUN_BADGE[r.status]}`}>{r.status}</span>
                  </td>
                  <td>{new Date(r.started_at).toLocaleString()}</td>
                  <td>
                    {r.status === 'failed'
                      ? `${r.error_code ?? ''}: ${r.error_detail ?? ''}`
                      : r.overrides.length > 0
                        ? `Overrides: ${r.overrides.map((o) => `${o.code} (${o.reason})`).join('; ')}`
                        : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
