import { Fragment, useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, apiFetch } from '../api/client';

/**
 * Front desk (O1): arrivals, departures and in-house guests with what the desk needs to act on
 * (room and its housekeeping state, registration, folio balance), check-in and check-out with the
 * room-ready and balance rules, room moves, registration, and walk-ins. All values come from the
 * API; the rules are the API's, this screen only asks for the reason when the API says one is needed.
 */
interface Props {
  readonly baseUrl: string;
  readonly token: string;
  readonly organizationId: string;
  readonly propertyId: string;
  readonly businessDate: string;
  readonly roomTypes: readonly { id: string; name: string; max_occupancy: number }[];
  readonly ratePlans: readonly { id: string; name: string; currency: string }[];
  readonly open: (reservationId: string) => void;
}
interface Row {
  readonly reservation_id: string;
  readonly confirmation_code: string;
  readonly status: string;
  readonly arrival: string;
  readonly departure: string;
  readonly adults: number;
  readonly version: number;
  readonly guest: { id: string; display_name: string } | null;
  readonly room_type: { name: string } | null;
  readonly room: { id: string; number: string; housekeeping_status: string | null } | null;
  readonly registration_complete: boolean;
  readonly balance: { currency: string; amount: string } | null;
  readonly flags: {
    needs_room: boolean;
    room_not_ready: boolean;
    balance_due: boolean;
    registration_pending: boolean;
  };
}
interface GuestHit {
  readonly id: string;
  readonly display_name: string;
}
type Mode = 'checkin' | 'checkout' | 'move' | 'register';

const MESSAGES: Readonly<Record<string, string>> = {
  'frontdesk.room_not_ready': 'The room is dirty (housekeeping). Give a reason to check in anyway.',
  'frontdesk.balance_due':
    'The folio has a balance. Settle it, or give a reason to check out with the balance open.',
  'frontdesk.no_room_ready':
    'No free room of that type is ready. The booking is kept in arrivals; assign a room when one is.',
  'frontdesk.same_room': 'The guest is already in that room.',
  'reservation.room_unavailable': 'That room is taken for part of the stay.',
  'iam.permission_denied': 'You do not have permission for that.',
};
const problem = (e: unknown) =>
  e instanceof ApiError
    ? (MESSAGES[e.code] ?? `${e.code} (${e.status})`)
    : 'The API could not be reached.';
const amount = (value: string, currency: string) =>
  `${currency} ${Number(value).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function FrontDeskPanel(props: Props) {
  const prefix = `/v1/organizations/${props.organizationId}/properties/${props.propertyId}`;
  const auth = { token: props.token };
  const [date, setDate] = useState(props.businessDate);
  const [arrivals, setArrivals] = useState<readonly Row[] | null>(null);
  const [departures, setDepartures] = useState<readonly Row[] | null>(null);
  const [inHouse, setInHouse] = useState<readonly Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<{ id: string; mode: Mode } | null>(null);
  const [reason, setReason] = useState('');
  const [freeRooms, setFreeRooms] = useState<readonly { id: string; number: string }[]>([]);
  const [roomChoice, setRoomChoice] = useState('');
  const [doc, setDoc] = useState({ type: 'passport', verified: true });
  const [walkIn, setWalkIn] = useState(false);

  const load = useCallback(() => {
    const q = `?date=${date}`;
    Promise.all([
      apiFetch<{ data: Row[] }>(props.baseUrl, `${prefix}/front-desk/arrivals${q}`, auth),
      apiFetch<{ data: Row[] }>(props.baseUrl, `${prefix}/front-desk/departures${q}`, auth),
      apiFetch<{ data: Row[] }>(props.baseUrl, `${prefix}/front-desk/in-house`, auth),
    ])
      .then(([a, d, i]) => {
        setArrivals(a.data);
        setDepartures(d.data);
        setInHouse(i.data);
      })
      .catch((e: unknown) => setError(problem(e)));
  }, [props.baseUrl, props.token, prefix, date]);
  useEffect(load, [load]);

  const act = (work: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    work()
      .then(() => {
        setNotice(done ?? null);
        setPanel(null);
        setReason('');
        load();
      })
      .catch((e: unknown) => setError(problem(e)))
      .finally(() => setBusy(false));
  };
  const post = (row: Row, action: string, body: unknown) =>
    apiFetch(props.baseUrl, `${prefix}/front-desk/stays/${row.reservation_id}/${action}`, {
      ...auth,
      method: 'POST',
      body,
      ifMatch: row.version,
    });

  const checkIn = (row: Row, override: boolean) =>
    apiFetch(props.baseUrl, `${prefix}/front-desk/stays/${row.reservation_id}/check-in`, {
      ...auth,
      method: 'POST',
      body: override ? { accept_room_not_ready: true, reason } : {},
      ifMatch: row.version,
    }).catch((e: unknown) => {
      if (e instanceof ApiError && e.code === 'frontdesk.room_not_ready')
        setPanel({ id: row.reservation_id, mode: 'checkin' });
      throw e;
    });
  const checkOut = (row: Row, override: boolean) =>
    post(row, 'check-out', override ? { balance_exception_reason: reason } : {}).catch(
      (e: unknown) => {
        if (e instanceof ApiError && e.code === 'frontdesk.balance_due')
          setPanel({ id: row.reservation_id, mode: 'checkout' });
        throw e;
      },
    );
  const openMove = (row: Row) => {
    setPanel({ id: row.reservation_id, mode: 'move' });
    setRoomChoice('');
    apiFetch<{ data: { id: string; number: string }[] }>(
      props.baseUrl,
      `${prefix}/reservations/${row.reservation_id}/available-rooms`,
      auth,
    )
      .then((r) => setFreeRooms(r.data))
      .catch((e: unknown) => setError(problem(e)));
  };

  const table = (rows: readonly Row[] | null, label: string, empty: string) => {
    if (rows === null) return <p className="muted">Loading…</p>;
    if (rows.length === 0) return <p className="muted">{empty}</p>;
    return (
      <table aria-label={label}>
        <thead>
          <tr>
            <th>Guest</th>
            <th>Booking</th>
            <th>Room</th>
            <th>Stay</th>
            <th>Status</th>
            <th>Needs attention</th>
            <th>Balance</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const alerts = [
              row.flags.needs_room && 'assign a room',
              row.flags.room_not_ready && 'room is dirty',
              row.flags.balance_due && 'balance due',
              row.status !== 'checked_out' && row.flags.registration_pending && 'registration',
            ].filter((x): x is string => x !== false);
            const active = panel?.id === row.reservation_id ? panel.mode : null;
            return (
              <Fragment key={row.reservation_id}>
                <tr>
                  <td>{row.guest?.display_name ?? '—'}</td>
                  <td>
                    <button
                      type="button"
                      className="link"
                      onClick={() => props.open(row.reservation_id)}
                    >
                      {row.confirmation_code}
                    </button>
                  </td>
                  <td>
                    {row.room === null ? (
                      <span className="muted">{row.room_type?.name ?? '—'}, unassigned</span>
                    ) : (
                      <>
                        {row.room.number}{' '}
                        {row.room.housekeeping_status !== null && (
                          <span className={`badge badge--hk-${row.room.housekeeping_status}`}>
                            {row.room.housekeeping_status}
                          </span>
                        )}
                      </>
                    )}
                  </td>
                  <td>
                    {row.arrival} → {row.departure}
                  </td>
                  <td>
                    <span className={`badge badge--${row.status}`}>
                      {row.status.replace('_', ' ')}
                    </span>
                  </td>
                  <td>{alerts.length === 0 ? '—' : alerts.join(', ')}</td>
                  <td>
                    {row.balance === null ? '—' : amount(row.balance.amount, row.balance.currency)}
                  </td>
                  <td className="actions">
                    {row.status === 'confirmed' && row.room !== null && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => act(() => checkIn(row, false), 'Checked in.')}
                      >
                        Check in
                      </button>
                    )}
                    {row.status === 'in_house' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => act(() => checkOut(row, false), 'Checked out.')}
                      >
                        Check out
                      </button>
                    )}
                    {(row.status === 'confirmed' || row.status === 'in_house') && (
                      <>
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() => openMove(row)}
                        >
                          {row.room === null ? 'Assign room' : 'Move room'}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy}
                          onClick={() => setPanel({ id: row.reservation_id, mode: 'register' })}
                        >
                          Registration
                        </button>
                      </>
                    )}
                  </td>
                </tr>
                {active !== null && (
                  <tr>
                    <td colSpan={8}>
                      {active === 'checkin' && (
                        <ReasonForm
                          prompt="Room is dirty. Reason to check in anyway"
                          submit="Check in anyway"
                          reason={reason}
                          setReason={setReason}
                          busy={busy}
                          onSubmit={() =>
                            act(() => checkIn(row, true), 'Checked in; the override is recorded.')
                          }
                          cancel={() => setPanel(null)}
                        />
                      )}
                      {active === 'checkout' && (
                        <ReasonForm
                          prompt={`Balance ${row.balance === null ? '' : amount(row.balance.amount, row.balance.currency)} is open. Reason to check out anyway (needs folio close permission; nothing is waived)`}
                          submit="Check out anyway"
                          reason={reason}
                          setReason={setReason}
                          busy={busy}
                          onSubmit={() =>
                            act(() => checkOut(row, true), 'Checked out; the override is recorded.')
                          }
                          cancel={() => setPanel(null)}
                        />
                      )}
                      {active === 'move' && (
                        <form
                          className="filters"
                          onSubmit={(e: FormEvent) => {
                            e.preventDefault();
                            act(
                              () => post(row, 'room-move', { room_id: roomChoice, reason }),
                              row.room === null ? 'Room assigned.' : 'Guest moved.',
                            );
                          }}
                        >
                          <label className="field field--inline">
                            Room
                            <select
                              required
                              value={roomChoice}
                              onChange={(e) => setRoomChoice(e.target.value)}
                            >
                              <option value="">Choose…</option>
                              {freeRooms.map((r) => (
                                <option key={r.id} value={r.id}>
                                  {r.number}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="field field--inline">
                            Reason
                            <input
                              required
                              minLength={3}
                              maxLength={200}
                              value={reason}
                              onChange={(e) => setReason(e.target.value)}
                            />
                          </label>
                          <div className="actions">
                            <button type="submit" disabled={busy}>
                              {row.room === null ? 'Assign' : 'Move'}
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              onClick={() => setPanel(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      )}
                      {active === 'register' && (
                        <form
                          className="filters"
                          onSubmit={(e: FormEvent) => {
                            e.preventDefault();
                            act(
                              () =>
                                apiFetch(
                                  props.baseUrl,
                                  `${prefix}/front-desk/stays/${row.reservation_id}/registration`,
                                  {
                                    ...auth,
                                    method: 'PUT',
                                    body: { id_document_type: doc.type, id_verified: doc.verified },
                                  },
                                ),
                              'Registration recorded.',
                            );
                          }}
                        >
                          <label className="field field--inline">
                            Identity document
                            <select
                              value={doc.type}
                              onChange={(e) => setDoc({ ...doc, type: e.target.value })}
                            >
                              <option value="passport">Passport</option>
                              <option value="national_id">National ID</option>
                              <option value="driving_licence">Driving licence</option>
                              <option value="other">Other</option>
                            </select>
                          </label>
                          <label className="field field--inline">
                            <input
                              type="checkbox"
                              checked={doc.verified}
                              onChange={(e) => setDoc({ ...doc, verified: e.target.checked })}
                            />{' '}
                            Checked against the guest
                          </label>
                          <div className="actions">
                            <button type="submit" disabled={busy}>
                              Record
                            </button>
                            <button
                              type="button"
                              className="secondary"
                              onClick={() => setPanel(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      )}
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    );
  };

  return (
    <div className="stack">
      <div className="filters">
        <label className="field field--inline">
          Date
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <div className="actions">
          <button type="button" onClick={() => setWalkIn(!walkIn)}>
            {walkIn ? 'Close walk-in' : 'Walk-in'}
          </button>
        </div>
      </div>
      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice !== null && <p role="status">{notice}</p>}
      {walkIn && (
        <WalkIn
          {...props}
          prefix={prefix}
          done={(message) => {
            setNotice(message);
            setWalkIn(false);
            load();
          }}
        />
      )}
      <h2>Arrivals ({arrivals?.length ?? 0})</h2>
      {table(arrivals, 'Arrivals', 'No arrivals.')}
      <h2>In house ({inHouse?.length ?? 0})</h2>
      {table(inHouse, 'In house', 'Nobody in house.')}
      <h2>Departures ({departures?.length ?? 0})</h2>
      {table(departures, 'Departures', 'No departures.')}
    </div>
  );
}

function ReasonForm(props: {
  prompt: string;
  submit: string;
  reason: string;
  setReason: (v: string) => void;
  busy: boolean;
  onSubmit: () => void;
  cancel: () => void;
}) {
  return (
    <form
      className="filters"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        props.onSubmit();
      }}
    >
      <label className="field field--inline">
        {props.prompt}
        <input
          required
          minLength={3}
          maxLength={200}
          value={props.reason}
          onChange={(e) => props.setReason(e.target.value)}
        />
      </label>
      <p className="muted">Do not enter guest personal details.</p>
      <div className="actions">
        <button type="submit" disabled={props.busy}>
          {props.submit}
        </button>
        <button type="button" className="secondary" onClick={props.cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function WalkIn(props: Props & { prefix: string; done: (message: string) => void }) {
  const auth = { token: props.token };
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const [guest, setGuest] = useState({ given_name: '', family_name: '', phone: '' });
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<readonly GuestHit[]>([]);
  const [picked, setPicked] = useState<GuestHit | null>(null);
  const [roomType, setRoomType] = useState(props.roomTypes[0]?.id ?? '');
  const [plan, setPlan] = useState(props.ratePlans[0]?.id ?? '');
  const [nights, setNights] = useState('1');
  const [adults, setAdults] = useState('1');
  const [checkIn, setCheckIn] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One key per attempt: a retry after a partial failure resumes instead of starting over.
  const [key, setKey] = useState(() => crypto.randomUUID());

  useEffect(() => {
    if (mode !== 'existing' || query.trim().length < 2) {
      setHits([]);
      return;
    }
    apiFetch<{ data: GuestHit[] }>(
      props.baseUrl,
      `/v1/organizations/${props.organizationId}/guests?q=${encodeURIComponent(query)}`,
      auth,
    )
      .then((r) => setHits(r.data))
      .catch(() => setHits([]));
  }, [mode, query, props.baseUrl, props.organizationId, props.token]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const who =
      mode === 'existing' && picked !== null
        ? { guest_id: picked.id }
        : {
            new: {
              given_name: guest.given_name,
              family_name: guest.family_name,
              ...(guest.phone === '' ? {} : { phone: guest.phone }),
            },
          };
    apiFetch<{ reservation: { confirmation_code: string; status: string } }>(
      props.baseUrl,
      `${props.prefix}/front-desk/walk-ins`,
      {
        ...auth,
        method: 'POST',
        idempotencyKey: key,
        body: {
          guest: who,
          room_type_id: roomType,
          rate_plan_id: plan,
          nights: Number(nights),
          adults: Number(adults),
          check_in: checkIn,
        },
      },
    )
      .then((r) => {
        setKey(crypto.randomUUID());
        props.done(
          `Walk-in ${r.reservation.confirmation_code}: ${r.reservation.status.replace('_', ' ')}.`,
        );
      })
      .catch((e: unknown) => setError(problem(e)))
      .finally(() => setBusy(false));
  };

  return (
    <form className="panel" onSubmit={submit} aria-label="Walk-in">
      <h2>Walk-in</h2>
      <div className="filters">
        <label className="field field--inline">
          <input type="radio" checked={mode === 'new'} onChange={() => setMode('new')} /> New guest
        </label>
        <label className="field field--inline">
          <input type="radio" checked={mode === 'existing'} onChange={() => setMode('existing')} />{' '}
          Existing guest
        </label>
      </div>
      {mode === 'new' ? (
        <div className="filters">
          <label className="field field--inline">
            Given name
            <input
              required
              value={guest.given_name}
              onChange={(e) => setGuest({ ...guest, given_name: e.target.value })}
            />
          </label>
          <label className="field field--inline">
            Family name
            <input
              required
              value={guest.family_name}
              onChange={(e) => setGuest({ ...guest, family_name: e.target.value })}
            />
          </label>
          <label className="field field--inline">
            Phone (+country code)
            <input
              value={guest.phone}
              onChange={(e) => setGuest({ ...guest, phone: e.target.value })}
            />
          </label>
        </div>
      ) : (
        <div>
          <label className="field field--inline">
            Find guest
            <input value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          {picked !== null && <p>Selected: {picked.display_name}</p>}
          <ul>
            {hits.map((g) => (
              <li key={g.id}>
                <button type="button" className="link" onClick={() => setPicked(g)}>
                  {g.display_name}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="filters">
        <label className="field field--inline">
          Room type
          <select value={roomType} onChange={(e) => setRoomType(e.target.value)}>
            {props.roomTypes.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field field--inline">
          Rate
          <select value={plan} onChange={(e) => setPlan(e.target.value)}>
            {props.ratePlans.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.currency})
              </option>
            ))}
          </select>
        </label>
        <label className="field field--inline">
          Nights
          <input
            type="number"
            min={1}
            max={30}
            value={nights}
            onChange={(e) => setNights(e.target.value)}
          />
        </label>
        <label className="field field--inline">
          Adults
          <input
            type="number"
            min={1}
            max={50}
            value={adults}
            onChange={(e) => setAdults(e.target.value)}
          />
        </label>
        <label className="field field--inline">
          <input type="checkbox" checked={checkIn} onChange={(e) => setCheckIn(e.target.checked)} />{' '}
          Check in now
        </label>
      </div>
      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy || (mode === 'existing' && picked === null)}>
          Create walk-in
        </button>
      </div>
    </form>
  );
}
