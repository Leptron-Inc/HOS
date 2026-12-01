import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ApiError, apiFetch } from '../api/client';
import { DashboardPanel } from './DashboardPanel';
import { FolioPanel } from './FolioPanel';
import { FrontDeskPanel } from './FrontDeskPanel';
import { HousekeepingPanel } from './HousekeepingPanel';
import { NightAuditPanel } from './NightAuditPanel';
import { Icon } from './icons';
import { ReportsPanel } from './ReportsPanel';
import { SetupPanel } from './SetupPanel';

/**
 * Hotel staff workspace for one property: front desk, reservations, new reservation (availability →
 * room type and rate → guest → booking) and guests. Every value shown comes from the cell API; API
 * errors are shown with their problem code. Billing and folios belong to F1 and are not here.
 */
interface Ctx {
  readonly baseUrl: string;
  readonly token: string;
  readonly organizationId: string;
  readonly propertyId: string;
  /** The property's current business date (its own time zone), from the API. */
  readonly businessDate: string;
}
interface RoomType {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly max_occupancy: number;
}
interface Room {
  readonly id: string;
  readonly room_type_id: string;
  readonly number: string;
  readonly status: string;
}
interface RatePlan {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly currency: string;
  readonly status: string;
}
interface Availability {
  readonly room_type_id: string;
  readonly room_type_code: string;
  readonly currency: string | null;
  readonly bookable: boolean;
  readonly total_amount: string | null;
  readonly reasons: readonly string[];
  readonly nights: readonly { readonly date: string; readonly available: number }[];
}
export interface Reservation {
  readonly id: string;
  readonly confirmation_code: string;
  readonly guest_id: string;
  readonly status: string;
  readonly source: string;
  readonly arrival: string;
  readonly departure: string;
  readonly nights: number;
  readonly adults: number;
  readonly children: number;
  readonly room_type_id: string;
  readonly rate_plan_id: string;
  readonly currency: string;
  readonly total_amount: string;
  readonly assigned_room_id: string | null;
  readonly notes: string | null;
  readonly failure_reason: string | null;
  readonly version: number;
}
interface GuestSummary {
  readonly id: string;
  readonly display_name: string;
  readonly status: string;
}
interface Guest {
  readonly id: string;
  readonly given_name: string | null;
  readonly family_name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly nationality: string | null;
  readonly language: string | null;
  readonly status: string;
  readonly merged_into: string | null;
  readonly version: number;
}
type Tab =
  | 'dashboard'
  | 'desk'
  | 'reservations'
  | 'new'
  | 'guests'
  | 'housekeeping'
  | 'reports'
  | 'audit'
  | 'setup';

const MESSAGES: Readonly<Record<string, string>> = {
  'payment.exceeds_balance': 'The payment is more than the amount still owed on the folio.',
  'reservation.arrival_in_past': 'An arrival cannot be changed to a date before today.',
};
const describe = (e: unknown) =>
  e instanceof ApiError
    ? (MESSAGES[e.code] ?? `${e.code} (${e.status})`)
    : 'The API could not be reached.';
const plusDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const money = (amount: string, currency: string | null) =>
  `${currency ?? ''} ${Number(amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`.trim();

const Status = ({ value }: { value: string }) => (
  <span className={`badge badge--${value}`}>{value.replace('_', ' ')}</span>
);
const Problem = ({ text }: { text: string | null }) =>
  text === null ? null : (
    <p className="error" role="alert">
      {text}
    </p>
  );

function usePropertyData(ctx: Ctx) {
  const [roomTypes, setRoomTypes] = useState<readonly RoomType[]>([]);
  const [ratePlans, setRatePlans] = useState<readonly RatePlan[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const prefix = `/v1/organizations/${ctx.organizationId}/properties/${ctx.propertyId}`;
  useEffect(() => {
    Promise.all([
      apiFetch<{ data: RoomType[] }>(ctx.baseUrl, `${prefix}/room-types`, { token: ctx.token }),
      apiFetch<{ data: RatePlan[] }>(ctx.baseUrl, `${prefix}/rate-plans`, { token: ctx.token }),
    ])
      .then(([types, plans]) => {
        setRoomTypes(types.data);
        setRatePlans(plans.data.filter((p) => p.status === 'active'));
      })
      .catch((e: unknown) => setError(describe(e)));
  }, [ctx.baseUrl, ctx.token, prefix, version]);
  return { roomTypes, ratePlans, error, prefix, reload: () => setVersion((v) => v + 1) };
}

export function PropertyWorkspace(
  props: Omit<Ctx, 'businessDate'> & { readonly propertyName: string },
) {
  const [businessDate, setBusinessDate] = useState<string | null>(null);
  const [dateError, setDateError] = useState<string | null>(null);
  const [dateVersion, setDateVersion] = useState(0);
  useEffect(() => {
    apiFetch<{ date: string }>(
      props.baseUrl,
      `/v1/organizations/${props.organizationId}/properties/${props.propertyId}/front-desk`,
      { token: props.token },
    )
      .then((d) => setBusinessDate(d.date))
      .catch((e: unknown) => setDateError(describe(e)));
  }, [props.baseUrl, props.token, props.organizationId, props.propertyId, dateVersion]);
  if (businessDate === null)
    return dateError === null ? <p className="muted">Loading…</p> : <Problem text={dateError} />;
  return (
    <PropertyWorkspaceFor
      {...props}
      businessDate={businessDate}
      refreshDate={() => setDateVersion((v) => v + 1)}
    />
  );
}

function PropertyWorkspaceFor(
  props: Ctx & { readonly propertyName: string; readonly refreshDate: () => void },
) {
  const ctx: Ctx = props;
  const data = usePropertyData(ctx);
  const [tab, setTab] = useState<Tab>('dashboard');
  const [reservationId, setReservationId] = useState<string | null>(null);
  const [guestId, setGuestId] = useState<string | null>(null);
  const typeName = (id: string) => data.roomTypes.find((t) => t.id === id)?.name ?? '—';
  const open = (id: string) => {
    setGuestId(null);
    setReservationId(id);
  };
  const openGuest = (id: string) => {
    setReservationId(null);
    setGuestId(id);
  };
  const go = (next: Tab) => {
    setReservationId(null);
    setGuestId(null);
    setTab(next);
  };
  let body: ReactNode;
  if (reservationId !== null)
    body = (
      <ReservationDetail
        ctx={ctx}
        id={reservationId}
        typeName={typeName}
        openGuest={openGuest}
        back={() => setReservationId(null)}
      />
    );
  else if (guestId !== null)
    body = <GuestDetail ctx={ctx} id={guestId} open={open} back={() => setGuestId(null)} />;
  else if (tab === 'dashboard') body = <DashboardPanel {...ctx} go={go} />;
  else if (tab === 'desk')
    body = (
      <FrontDeskPanel {...ctx} roomTypes={data.roomTypes} ratePlans={data.ratePlans} open={open} />
    );
  else if (tab === 'reservations')
    body = <Reservations ctx={ctx} typeName={typeName} open={open} />;
  else if (tab === 'new')
    body = (
      <NewReservation
        ctx={ctx}
        roomTypes={data.roomTypes}
        ratePlans={data.ratePlans}
        booked={open}
      />
    );
  else if (tab === 'housekeeping') body = <HousekeepingPanel {...ctx} />;
  else if (tab === 'reports') body = <ReportsPanel {...ctx} />;
  else if (tab === 'audit')
    body = <NightAuditPanel {...ctx} open={open} dateChanged={props.refreshDate} />;
  else if (tab === 'setup') body = <SetupPanel {...ctx} changed={data.reload} />;
  else body = <Guests ctx={ctx} openGuest={openGuest} />;
  const items = [
    ['dashboard', 'Dashboard'],
    ['desk', 'Front desk'],
    ['reservations', 'Reservations'],
    ['new', 'New reservation'],
    ['guests', 'Guests'],
    ['housekeeping', 'Housekeeping'],
    ['audit', 'Night audit'],
    ['reports', 'Reports'],
    ['setup', 'Setup'],
  ] as const;
  const here = (key: Tab) => tab === key && reservationId === null && guestId === null;
  const nav = (
    <nav className="nav" aria-label="Property workspace">
      {items.map(([key, label]) => (
        <button
          key={key}
          type="button"
          className={here(key) ? 'nav__item nav__item--active' : 'nav__item'}
          aria-current={here(key) ? 'page' : undefined}
          onClick={() => go(key)}
        >
          <Icon name={key} />
          <span className="nav__text">{label}</span>
        </button>
      ))}
    </nav>
  );
  // In the application shell the navigation lives in the sidebar; standalone it stays inline.
  const sidebar = document.getElementById('app-nav');
  return (
    <section className="stack" aria-labelledby="property-heading">
      <div className="page-header">
        <div>
          <h1 id="property-heading">{props.propertyName}</h1>
          <p>Business date {props.businessDate}</p>
        </div>
      </div>
      {sidebar === null ? <div className="tabs">{nav}</div> : createPortal(nav, sidebar)}
      <Problem text={data.error} />
      {body}
    </section>
  );
}

// ---------------------------------------------------------------- front desk and lists

function ReservationTable(props: {
  readonly rows: readonly Reservation[];
  readonly typeName: (id: string) => string;
  readonly open: (id: string) => void;
  readonly empty: string;
}) {
  if (props.rows.length === 0) return <p className="muted">{props.empty}</p>;
  return (
    <table>
      <thead>
        <tr>
          <th>Confirmation</th>
          <th>Stay</th>
          <th>Room type</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        {props.rows.map((r) => (
          <tr key={r.id}>
            <td>
              <button type="button" className="link" onClick={() => props.open(r.id)}>
                {r.confirmation_code}
              </button>
            </td>
            <td>
              {r.arrival} → {r.departure}
            </td>
            <td>{props.typeName(r.room_type_id)}</td>
            <td>
              <Status value={r.status} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Reservations(props: {
  ctx: Ctx;
  typeName: (id: string) => string;
  open: (id: string) => void;
}) {
  const { ctx } = props;
  const [status, setStatus] = useState('');
  const [arrival, setArrival] = useState('');
  const [rows, setRows] = useState<readonly Reservation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const q = new URLSearchParams();
    if (status !== '') q.set('status', status);
    if (arrival !== '') q.set('arrival', arrival);
    setError(null);
    apiFetch<{ data: Reservation[] }>(
      ctx.baseUrl,
      `/v1/organizations/${ctx.organizationId}/properties/${ctx.propertyId}/reservations?${q.toString()}`,
      { token: ctx.token },
    )
      .then((r) => setRows(r.data))
      .catch((e: unknown) => setError(describe(e)));
  }, [ctx, status, arrival]);
  return (
    <div>
      <div className="filters">
        <label className="field">
          Status
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Any</option>
            {[
              'pending',
              'confirmed',
              'in_house',
              'checked_out',
              'cancelled',
              'no_show',
              'failed',
            ].map((s) => (
              <option key={s} value={s}>
                {s.replace('_', ' ')}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Arrival
          <input type="date" value={arrival} onChange={(e) => setArrival(e.target.value)} />
        </label>
      </div>
      <Problem text={error} />
      {rows !== null && (
        <ReservationTable
          rows={rows}
          typeName={props.typeName}
          open={props.open}
          empty="No reservations match."
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- new reservation

function NewReservation(props: {
  ctx: Ctx;
  roomTypes: readonly RoomType[];
  ratePlans: readonly RatePlan[];
  booked: (id: string) => void;
}) {
  const { ctx } = props;
  const prefix = `/v1/organizations/${ctx.organizationId}/properties/${ctx.propertyId}`;
  const [arrival, setArrival] = useState(ctx.businessDate);
  const [departure, setDeparture] = useState(plusDays(ctx.businessDate, 1));
  const [adults, setAdults] = useState(2);
  const [planId, setPlanId] = useState('');
  const [results, setResults] = useState<readonly Availability[] | null>(null);
  const [choice, setChoice] = useState<Availability | null>(null);
  const [guest, setGuest] = useState<GuestSummary | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // An arrival before the property's date needs a reason (and the back-dating permission).
  const backdated = arrival < ctx.businessDate;
  const plan = props.ratePlans.find((p) => p.id === planId) ?? props.ratePlans[0];

  const search = (event: FormEvent) => {
    event.preventDefault();
    if (plan === undefined) return;
    setError(null);
    setChoice(null);
    apiFetch<{ data: Availability[] }>(
      ctx.baseUrl,
      `${prefix}/availability?arrival=${arrival}&departure=${departure}&rate_plan_id=${plan.id}`,
      { token: ctx.token },
    )
      .then((r) => setResults(r.data))
      .catch((e: unknown) => setError(describe(e)));
  };
  const book = () => {
    if (choice === null || guest === null || plan === undefined) return;
    setBusy(true);
    setError(null);
    apiFetch<Reservation>(ctx.baseUrl, `${prefix}/reservations`, {
      token: ctx.token,
      method: 'POST',
      body: {
        guest_id: guest.id,
        room_type_id: choice.room_type_id,
        rate_plan_id: plan.id,
        arrival,
        departure,
        adults,
        source: 'phone',
        ...(backdated ? { backdated_reason: reason.trim() } : {}),
      },
    })
      .then((r) => props.booked(r.id))
      .catch((e: unknown) => setError(describe(e)))
      .finally(() => setBusy(false));
  };

  if (props.ratePlans.length === 0)
    return <p className="muted">No active rate plan: create one before taking reservations.</p>;
  return (
    <div className="stack">
      <form className="filters" onSubmit={search} aria-label="Availability search">
        <label className="field">
          Arrival
          <input
            type="date"
            value={arrival}
            required
            onChange={(e) => setArrival(e.target.value)}
          />
        </label>
        <label className="field">
          Departure
          <input
            type="date"
            value={departure}
            required
            onChange={(e) => setDeparture(e.target.value)}
          />
        </label>
        <label className="field">
          Adults
          <input
            type="number"
            min={1}
            max={10}
            value={adults}
            onChange={(e) => setAdults(Number(e.target.value))}
          />
        </label>
        <label className="field">
          Rate plan
          <select value={plan?.id ?? ''} onChange={(e) => setPlanId(e.target.value)}>
            {props.ratePlans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.currency})
              </option>
            ))}
          </select>
        </label>
        <div className="actions">
          <button type="submit">Search availability</button>
        </div>
      </form>
      <Problem text={error} />
      {results !== null && (
        <table aria-label="Availability">
          <thead>
            <tr>
              <th>Room type</th>
              <th>Rooms free (fewest night)</th>
              <th>Total</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {results.map((a) => {
              const type = props.roomTypes.find((t) => t.id === a.room_type_id);
              const fits = type === undefined || adults <= type.max_occupancy;
              return (
                <tr
                  key={a.room_type_id}
                  className={choice?.room_type_id === a.room_type_id ? 'selected' : undefined}
                >
                  <td>{type?.name ?? a.room_type_code}</td>
                  <td>{Math.min(...a.nights.map((n) => n.available))}</td>
                  <td>{a.total_amount === null ? '—' : money(a.total_amount, a.currency)}</td>
                  <td>
                    {a.bookable && fits ? (
                      <button type="button" className="secondary" onClick={() => setChoice(a)}>
                        Select {type?.name ?? a.room_type_code}
                      </button>
                    ) : (
                      <span className="muted">
                        {fits
                          ? a.reasons.join(', ').replaceAll('_', ' ')
                          : `sleeps ${type?.max_occupancy ?? '?'}`}
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {choice !== null && (
        <div className="stack">
          <h2>Guest</h2>
          {guest === null ? (
            <GuestPicker ctx={ctx} picked={setGuest} />
          ) : (
            <p>
              {guest.display_name}{' '}
              <button type="button" className="link" onClick={() => setGuest(null)}>
                change
              </button>
            </p>
          )}
          {guest !== null && backdated && (
            <label className="field">
              Reason for a past arrival
              <input
                value={reason}
                maxLength={200}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Why is this stay being entered after it began?"
              />
              <span className="muted">
                Needs the back-dating permission; recorded in the audit trail with your name.
              </span>
            </label>
          )}
          {guest !== null && (
            <div className="actions">
              <button
                type="button"
                disabled={busy || (backdated && reason.trim().length < 3)}
                onClick={book}
              >
                Book{' '}
                {props.roomTypes.find((t) => t.id === choice.room_type_id)?.name ??
                  choice.room_type_code}
                , {choice.total_amount === null ? '' : money(choice.total_amount, choice.currency)}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function GuestPicker(props: { ctx: Ctx; picked: (g: GuestSummary) => void }) {
  const { ctx } = props;
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<readonly GuestSummary[] | null>(null);
  const [form, setForm] = useState({ given_name: '', family_name: '', email: '', phone: '' });
  const [error, setError] = useState<string | null>(null);
  const search = (event: FormEvent) => {
    event.preventDefault();
    apiFetch<{ data: GuestSummary[] }>(
      ctx.baseUrl,
      `/v1/organizations/${ctx.organizationId}/guests?q=${encodeURIComponent(query)}`,
      { token: ctx.token },
    )
      .then((r) => setFound(r.data))
      .catch((e: unknown) => setError(describe(e)));
  };
  const create = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    apiFetch<Guest>(ctx.baseUrl, `/v1/organizations/${ctx.organizationId}/guests`, {
      token: ctx.token,
      method: 'POST',
      body: {
        given_name: form.given_name,
        family_name: form.family_name,
        ...(form.email !== '' ? { email: form.email } : {}),
        ...(form.phone !== '' ? { phone: form.phone } : {}),
      },
    })
      .then((g) =>
        props.picked({
          id: g.id,
          display_name: `${g.given_name ?? ''} ${g.family_name ?? ''}`.trim(),
          status: g.status,
        }),
      )
      .catch((e: unknown) => setError(describe(e)));
  };
  return (
    <div className="columns">
      <form onSubmit={search} aria-label="Find guest">
        <label className="field">
          Find a guest (name)
          <input value={query} required onChange={(e) => setQuery(e.target.value)} />
        </label>
        <div className="actions">
          <button type="submit" className="secondary">
            Find
          </button>
        </div>
        {found !== null &&
          (found.length === 0 ? (
            <p className="muted">No guest found.</p>
          ) : (
            <ul className="plain">
              {found.map((g) => (
                <li key={g.id}>
                  <button type="button" className="link" onClick={() => props.picked(g)}>
                    {g.display_name}
                  </button>
                </li>
              ))}
            </ul>
          ))}
      </form>
      <form onSubmit={create} aria-label="New guest">
        <label className="field">
          Given name
          <input
            value={form.given_name}
            required
            onChange={(e) => setForm({ ...form, given_name: e.target.value })}
          />
        </label>
        <label className="field">
          Family name
          <input
            value={form.family_name}
            required
            onChange={(e) => setForm({ ...form, family_name: e.target.value })}
          />
        </label>
        <label className="field">
          Email
          <input
            type="email"
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
          />
        </label>
        <label className="field">
          Phone (+country code)
          <input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
        </label>
        <div className="actions">
          <button type="submit" className="secondary">
            Create guest
          </button>
        </div>
      </form>
      <Problem text={error} />
    </div>
  );
}

// ---------------------------------------------------------------- reservation detail

function ReservationDetail(props: {
  ctx: Ctx;
  id: string;
  typeName: (id: string) => string;
  openGuest: (id: string) => void;
  back: () => void;
}) {
  const { ctx, id } = props;
  const prefix = `/v1/organizations/${ctx.organizationId}/properties/${ctx.propertyId}`;
  const [r, setR] = useState<Reservation | null>(null);
  const [guestName, setGuestName] = useState('');
  const [rooms, setRooms] = useState<readonly Room[]>([]);
  const [freeRooms, setFreeRooms] = useState<readonly { id: string; number: string }[]>([]);
  const [roomId, setRoomId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    apiFetch<Reservation>(ctx.baseUrl, `${prefix}/reservations/${id}`, { token: ctx.token })
      .then((res) => {
        setR(res);
        return Promise.all([
          apiFetch<Guest>(
            ctx.baseUrl,
            `/v1/organizations/${ctx.organizationId}/guests/${res.guest_id}`,
            { token: ctx.token },
          ),
          apiFetch<{ data: Room[] }>(
            ctx.baseUrl,
            `${prefix}/rooms?room_type_id=${res.room_type_id}`,
            { token: ctx.token },
          ),
          ['confirmed', 'in_house'].includes(res.status)
            ? apiFetch<{ data: { id: string; number: string }[] }>(
                ctx.baseUrl,
                `${prefix}/reservations/${res.id}/available-rooms`,
                { token: ctx.token },
              )
            : Promise.resolve({ data: [] }),
        ]);
      })
      .then(([g, rs, free]) => {
        setGuestName(`${g.given_name ?? ''} ${g.family_name ?? ''}`.trim() || '[erased]');
        setRooms(rs.data);
        setFreeRooms(free.data);
      })
      .catch((e: unknown) => setError(describe(e)));
  }, [ctx, id, prefix]);
  useEffect(load, [load]);
  const act = (path: string, body?: unknown) => {
    if (r === null) return;
    setBusy(true);
    setError(null);
    apiFetch<Reservation>(ctx.baseUrl, `${prefix}/reservations/${id}/${path}`, {
      token: ctx.token,
      method: 'POST',
      ifMatch: r.version,
      ...(body !== undefined ? { body } : {}),
    })
      .then((next) => {
        setR(next);
        load();
      })
      .catch((e: unknown) => setError(describe(e)))
      .finally(() => setBusy(false));
  };
  if (r === null)
    return error === null ? <p className="muted">Loading…</p> : <Problem text={error} />;
  const roomNumber =
    rooms.find((x) => x.id === r.assigned_room_id)?.number ??
    (r.assigned_room_id === null ? 'not assigned' : '—');
  return (
    <div className="stack">
      <p>
        <button type="button" className="link" onClick={props.back}>
          ← Back
        </button>
      </p>
      <h2>
        Reservation {r.confirmation_code} <Status value={r.status} />
      </h2>
      <dl className="kv">
        <dt>Guest</dt>
        <dd>
          <button type="button" className="link" onClick={() => props.openGuest(r.guest_id)}>
            {guestName}
          </button>
        </dd>
        <dt>Stay</dt>
        <dd>
          {r.arrival} → {r.departure} ({r.nights} {r.nights === 1 ? 'night' : 'nights'})
        </dd>
        <dt>Room type</dt>
        <dd>{props.typeName(r.room_type_id)}</dd>
        <dt>Room</dt>
        <dd>{roomNumber}</dd>
        <dt>Guests</dt>
        <dd>
          {r.adults} adults{r.children > 0 ? `, ${r.children} children` : ''}
        </dd>
        <dt>Total</dt>
        <dd>{money(r.total_amount, r.currency)}</dd>
        <dt>Source</dt>
        <dd>{r.source.replace('_', ' ')}</dd>
        {r.failure_reason !== null && (
          <>
            <dt>Failure</dt>
            <dd>{r.failure_reason.replaceAll('_', ' ')}</dd>
          </>
        )}
      </dl>
      {(r.status === 'confirmed' || r.status === 'in_house') && (
        <div className="filters">
          <label className="field">
            Assign room
            <select value={roomId} onChange={(e) => setRoomId(e.target.value)}>
              <option value="">Choose a room</option>
              {freeRooms.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.number}
                </option>
              ))}
            </select>
          </label>
          <div className="actions">
            <button
              type="button"
              className="secondary"
              disabled={busy || roomId === ''}
              onClick={() => act('room-assignment', { room_id: roomId })}
            >
              Assign
            </button>
          </div>
        </div>
      )}
      <div className="actions">
        {r.status === 'confirmed' && (
          <button type="button" disabled={busy} onClick={() => act('check-in')}>
            Check in
          </button>
        )}
        {r.status === 'in_house' && (
          <button type="button" disabled={busy} onClick={() => act('check-out')}>
            Check out
          </button>
        )}
        {(r.status === 'confirmed' || r.status === 'pending') && (
          <button type="button" className="secondary" disabled={busy} onClick={() => act('cancel')}>
            Cancel reservation
          </button>
        )}
        {r.status === 'confirmed' && r.arrival < ctx.businessDate && (
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => act('no-show')}
          >
            Record no-show
          </button>
        )}
      </div>
      <Problem text={error} />
      {(r.status === 'in_house' || r.status === 'checked_out') && (
        <FolioPanel
          baseUrl={ctx.baseUrl}
          token={ctx.token}
          organizationId={ctx.organizationId}
          propertyId={ctx.propertyId}
          reservationId={r.id}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- guests

function Guests(props: { ctx: Ctx; openGuest: (id: string) => void }) {
  const { ctx } = props;
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<readonly GuestSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const search = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    apiFetch<{ data: GuestSummary[] }>(
      ctx.baseUrl,
      `/v1/organizations/${ctx.organizationId}/guests?q=${encodeURIComponent(query)}`,
      { token: ctx.token },
    )
      .then((r) => setFound(r.data))
      .catch((e: unknown) => setError(describe(e)));
  };
  return (
    <div>
      <form className="filters" onSubmit={search} aria-label="Guest search">
        <label className="field">
          Name
          <input value={query} required onChange={(e) => setQuery(e.target.value)} />
        </label>
        <div className="actions">
          <button type="submit">Search guests</button>
        </div>
      </form>
      <Problem text={error} />
      {found !== null &&
        (found.length === 0 ? (
          <p className="muted">No guest found.</p>
        ) : (
          <ul className="plain">
            {found.map((g) => (
              <li key={g.id}>
                <button type="button" className="link" onClick={() => props.openGuest(g.id)}>
                  {g.display_name}
                </button>{' '}
                <Status value={g.status} />
              </li>
            ))}
          </ul>
        ))}
    </div>
  );
}

function GuestDetail(props: {
  ctx: Ctx;
  id: string;
  open: (id: string) => void;
  back: () => void;
}) {
  const { ctx, id } = props;
  const org = `/v1/organizations/${ctx.organizationId}`;
  const [guest, setGuest] = useState<Guest | null>(null);
  const [stays, setStays] = useState<
    readonly {
      reservation_id: string;
      property_id: string;
      arrival: string;
      departure: string;
      status: string;
    }[]
  >([]);
  const [consents, setConsents] = useState<
    readonly { purpose: string; channel: string; status: string; recorded_at: string }[]
  >([]);
  const [duplicates, setDuplicates] = useState<
    readonly { guest: GuestSummary; reasons: string[] }[]
  >([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    Promise.all([
      apiFetch<Guest>(ctx.baseUrl, `${org}/guests/${id}`, { token: ctx.token }),
      apiFetch<{ data: typeof stays }>(ctx.baseUrl, `${org}/guests/${id}/stays`, {
        token: ctx.token,
      }),
      apiFetch<{ current: typeof consents }>(ctx.baseUrl, `${org}/guests/${id}/consents`, {
        token: ctx.token,
      }),
      apiFetch<{ data: typeof duplicates }>(ctx.baseUrl, `${org}/guests/${id}/duplicates`, {
        token: ctx.token,
      }),
    ])
      .then(([g, s, c, d]) => {
        setGuest(g);
        setStays(s.data);
        setConsents(c.current);
        setDuplicates(d.data);
      })
      .catch((e: unknown) => setError(describe(e)));
  }, [ctx, id, org]);
  if (guest === null)
    return error === null ? <p className="muted">Loading…</p> : <Problem text={error} />;
  return (
    <div className="stack">
      <p>
        <button type="button" className="link" onClick={props.back}>
          ← Back
        </button>
      </p>
      <h2>
        {`${guest.given_name ?? ''} ${guest.family_name ?? ''}`.trim() || '[erased]'}{' '}
        <Status value={guest.status} />
      </h2>
      <dl className="kv">
        <dt>Email</dt>
        <dd>{guest.email ?? '—'}</dd>
        <dt>Phone</dt>
        <dd>{guest.phone ?? '—'}</dd>
        <dt>Nationality</dt>
        <dd>{guest.nationality ?? '—'}</dd>
        <dt>Language</dt>
        <dd>{guest.language ?? '—'}</dd>
      </dl>
      <h2>Stay history</h2>
      {stays.length === 0 ? (
        <p className="muted">No stays recorded yet.</p>
      ) : (
        <table aria-label="Stay history">
          <thead>
            <tr>
              <th>Stay</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {stays.map((s) => (
              <tr key={s.reservation_id}>
                <td>
                  {s.arrival} → {s.departure}
                </td>
                <td>
                  <Status value={s.status} />
                </td>
                <td>
                  {s.property_id === ctx.propertyId && (
                    <button
                      type="button"
                      className="link"
                      onClick={() => props.open(s.reservation_id)}
                    >
                      Open
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h2>Consent</h2>
      {consents.length === 0 ? (
        <p className="muted">No consent recorded.</p>
      ) : (
        <ul className="plain">
          {consents.map((c) => (
            <li key={`${c.purpose}-${c.channel}`}>
              {c.purpose.replace('_', ' ')} by {c.channel}: <Status value={c.status} />
            </li>
          ))}
        </ul>
      )}
      {duplicates.length > 0 && (
        <>
          <h2>Possible duplicates</h2>
          <ul className="plain">
            {duplicates.map((d) => (
              <li key={d.guest.id}>
                {d.guest.display_name}{' '}
                <span className="muted">({d.reasons.join(', ').replaceAll('_', ' ')})</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
