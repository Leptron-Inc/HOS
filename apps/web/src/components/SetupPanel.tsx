import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, apiFetch } from '../api/client';

/**
 * Property setup (B1): room types, rooms, rate plans, nightly rates and stay restrictions. Everything
 * shown comes from the API and every change is a real, permission-checked, audited B1 request; the API
 * refuses what the signed-in user may not do and the reason is shown, never hidden.
 */
interface Props {
  readonly baseUrl: string;
  readonly token: string;
  readonly organizationId: string;
  readonly propertyId: string;
  readonly businessDate: string;
  /** Called after any change, so the other screens reload room types and rate plans. */
  readonly changed: () => void;
}
interface RoomType {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly max_occupancy: number;
  readonly status: 'active' | 'inactive';
  readonly version: number;
}
interface Room {
  readonly id: string;
  readonly room_type_id: string;
  readonly number: string;
  readonly floor: string | null;
  readonly status: 'active' | 'inactive';
  readonly version: number;
}
interface RatePlan {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly currency: string;
  readonly status: 'active' | 'inactive';
  readonly version: number;
}
interface Night {
  readonly date: string;
  readonly total: number;
  readonly held: number;
  readonly available: number;
  readonly rate: string | null;
  readonly closed_to_arrival: boolean;
  readonly stop_sell: boolean;
  readonly min_stay: number | null;
  readonly max_stay: number | null;
}
type Section = 'types' | 'rooms' | 'plans' | 'rates';

const MESSAGES: Readonly<Record<string, string>> = {
  'inventory.room_number_taken': 'That room number already exists in this property.',
  'inventory.room_type_code_taken': 'That room type code is already used in this property.',
  'inventory.rate_plan_code_taken': 'That rate plan code is already used in this property.',
  'inventory.total_below_held': 'That total is below the rooms already held for a night.',
  'inventory.room_in_use':
    'A guest is assigned to this room for a current or future stay. Move the stay to another room first.',
  version_conflict: 'Someone else changed this; the list was reloaded. Try again.',
  'iam.permission_denied': 'You do not have permission for that.',
};
const describe = (e: unknown) =>
  e instanceof ApiError
    ? (MESSAGES[e.code] ?? `${e.code} (${e.status})`)
    : 'The API could not be reached.';

const plusDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const WEEKDAYS: readonly (readonly [number, string])[] = [
  [1, 'Mon'],
  [2, 'Tue'],
  [3, 'Wed'],
  [4, 'Thu'],
  [5, 'Fri'],
  [6, 'Sat'],
  [0, 'Sun'],
];
const weekdayName = (date: string) =>
  ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(`${date}T00:00:00Z`).getUTCDay()];
const ROOM_NUMBER = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,15}$/;
const AMOUNT = /^\d{1,14}(\.\d{1,4})?$/;

/**
 * "101, 102, 110-115, 2A" becomes the list of room numbers. A numeric range keeps leading zeros
 * ("001-003"); duplicates are dropped. Returns the problem text instead when the input is not usable.
 */
export function parseRoomNumbers(input: string): { numbers: string[] } | { error: string } {
  const out: string[] = [];
  for (const token of input.split(/[,\s]+/).filter((t) => t !== '')) {
    const range = /^(\d+)-(\d+)$/.exec(token);
    if (range !== null) {
      const [, from = '', to = ''] = range;
      const a = Number(from);
      const b = Number(to);
      if (b < a) return { error: `"${token}" runs backwards` };
      if (b - a >= 300) return { error: `"${token}" is more than 300 rooms` };
      for (let n = a; n <= b; n += 1)
        out.push(from.startsWith('0') ? String(n).padStart(from.length, '0') : String(n));
    } else out.push(token);
  }
  const numbers = [...new Set(out)];
  if (numbers.length === 0) return { error: 'Enter at least one room number.' };
  if (numbers.length > 500) return { error: 'At most 500 rooms at a time.' };
  const bad = numbers.find((n) => !ROOM_NUMBER.test(n));
  if (bad !== undefined) return { error: `"${bad}" is not a valid room number.` };
  return { numbers };
}

export function SetupPanel(props: Props) {
  const prefix = `/v1/organizations/${props.organizationId}/properties/${props.propertyId}`;
  const auth = { token: props.token };
  const [section, setSection] = useState<Section>('types');
  const [types, setTypes] = useState<readonly RoomType[]>([]);
  const [rooms, setRooms] = useState<readonly Room[]>([]);
  const [plans, setPlans] = useState<readonly RatePlan[]>([]);
  const [currency, setCurrency] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    return Promise.all([
      apiFetch<{ data: RoomType[] }>(props.baseUrl, `${prefix}/room-types`, auth),
      apiFetch<{ data: Room[] }>(props.baseUrl, `${prefix}/rooms`, auth),
      apiFetch<{ data: RatePlan[] }>(props.baseUrl, `${prefix}/rate-plans`, auth),
    ])
      .then(([t, r, p]) => {
        setTypes(t.data);
        setRooms(r.data);
        setPlans(p.data);
        setLoaded(true);
      })
      .catch((e: unknown) => setError(describe(e)));
  }, [props.baseUrl, props.token, prefix]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    apiFetch<{ settings: Record<string, { value: unknown }> }>(
      props.baseUrl,
      `${prefix}/configuration`,
      auth,
    )
      .then((c) => {
        const v = c.settings['localization.currency']?.value;
        if (typeof v === 'string') setCurrency(v);
      })
      .catch(() => undefined);
  }, [props.baseUrl, props.token, prefix]);

  /** Runs a change, reloads on success or conflict, and tells the other screens. */
  const run = async (work: () => Promise<unknown>, done?: string): Promise<boolean> => {
    setError(null);
    setNotice(null);
    try {
      await work();
      await load();
      props.changed();
      if (done !== undefined) setNotice(done);
      return true;
    } catch (e) {
      setError(describe(e));
      if (e instanceof ApiError && e.code === 'version_conflict') await load();
      return false;
    }
  };

  return (
    <div className="stack">
      <div className="page-header">
        <div>
          <h2>Property setup</h2>
          <p>
            Room types, rooms, rate plans and rates. Changes apply to bookings made from now on;
            existing reservations keep the prices they were made at.
          </p>
        </div>
      </div>
      <nav className="tabs" aria-label="Setup sections">
        {(
          [
            ['types', 'Room types'],
            ['rooms', 'Rooms'],
            ['plans', 'Rate plans'],
            ['rates', 'Rates and restrictions'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={section === key ? 'tab tab--active' : 'tab'}
            onClick={() => {
              setSection(key);
              setError(null);
              setNotice(null);
            }}
          >
            {label}
          </button>
        ))}
      </nav>
      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {notice !== null && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {!loaded && error === null && <p className="muted">Loading…</p>}
      {loaded && section === 'types' && (
        <RoomTypes {...props} prefix={prefix} types={types} rooms={rooms} run={run} />
      )}
      {loaded && section === 'rooms' && (
        <Rooms {...props} prefix={prefix} types={types} rooms={rooms} run={run} />
      )}
      {loaded && section === 'plans' && (
        <RatePlans {...props} prefix={prefix} plans={plans} currency={currency} run={run} />
      )}
      {loaded && section === 'rates' && (
        <Rates {...props} prefix={prefix} types={types} plans={plans} run={run} />
      )}
    </div>
  );
}

type Run = (work: () => Promise<unknown>, done?: string) => Promise<boolean>;
type Section0 = Props & { readonly prefix: string; readonly run: Run };

// ---------------------------------------------------------------- room types

function RoomTypes(props: Section0 & { types: readonly RoomType[]; rooms: readonly Room[] }) {
  const [form, setForm] = useState({ code: '', name: '', max: '2' });
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState({ name: '', max: '2' });
  const auth = { token: props.token };

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const ok = await props.run(
      () =>
        apiFetch(props.baseUrl, `${props.prefix}/room-types`, {
          ...auth,
          method: 'POST',
          body: {
            code: form.code.trim().toUpperCase(),
            name: form.name.trim(),
            max_occupancy: Number(form.max),
          },
        }),
      `Room type ${form.code.trim().toUpperCase()} added. Add its rooms under Rooms.`,
    );
    if (ok) setForm({ code: '', name: '', max: '2' });
  };
  const save = (t: RoomType) =>
    props
      .run(
        () =>
          apiFetch(props.baseUrl, `${props.prefix}/room-types/${t.id}`, {
            ...auth,
            method: 'PATCH',
            ifMatch: t.version,
            body: { name: draft.name.trim(), max_occupancy: Number(draft.max) },
          }),
        `Room type ${t.code} updated.`,
      )
      .then((ok) => ok && setEditing(null));
  const setStatus = (t: RoomType) =>
    props.run(
      () =>
        apiFetch(props.baseUrl, `${props.prefix}/room-types/${t.id}`, {
          ...auth,
          method: 'PATCH',
          ifMatch: t.version,
          body: { status: t.status === 'active' ? 'inactive' : 'active' },
        }),
      t.status === 'active' ? `${t.code} is no longer sellable.` : `${t.code} is sellable again.`,
    );

  return (
    <section className="panel" aria-labelledby="types-heading">
      <h2 id="types-heading">Room types</h2>
      {props.types.length === 0 ? (
        <p className="muted">No room types yet. Add the first one below.</p>
      ) : (
        <table aria-label="Room types">
          <thead>
            <tr>
              <th>Code</th>
              <th>Name</th>
              <th>Sleeps</th>
              <th>Active rooms</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {props.types.map((t) => (
              <tr key={t.id}>
                <td>{t.code}</td>
                {editing === t.id ? (
                  <>
                    <td>
                      <input
                        aria-label={`Name of ${t.code}`}
                        value={draft.name}
                        maxLength={100}
                        onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                      />
                    </td>
                    <td>
                      <input
                        aria-label={`Sleeps for ${t.code}`}
                        type="number"
                        min={1}
                        max={50}
                        value={draft.max}
                        onChange={(e) => setDraft({ ...draft, max: e.target.value })}
                      />
                    </td>
                  </>
                ) : (
                  <>
                    <td>{t.name}</td>
                    <td>{t.max_occupancy}</td>
                  </>
                )}
                <td>
                  {
                    props.rooms.filter((r) => r.room_type_id === t.id && r.status === 'active')
                      .length
                  }
                </td>
                <td>
                  <span className={`badge badge--${t.status}`}>{t.status}</span>
                </td>
                <td>
                  <div className="actions">
                    {editing === t.id ? (
                      <>
                        <button type="button" onClick={() => void save(t)}>
                          Save {t.code}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => setEditing(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => {
                            setEditing(t.id);
                            setDraft({ name: t.name, max: String(t.max_occupancy) });
                          }}
                        >
                          Edit {t.code}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => void setStatus(t)}
                        >
                          {t.status === 'active' ? 'Deactivate' : 'Activate'} {t.code}
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h2>Add a room type</h2>
      <form className="filters" onSubmit={(e) => void add(e)} aria-label="Add room type">
        <label className="field field--inline">
          Code
          <input
            value={form.code}
            required
            maxLength={16}
            placeholder="DLX"
            onChange={(e) => setForm({ ...form, code: e.target.value })}
          />
        </label>
        <label className="field">
          Name
          <input
            value={form.name}
            required
            maxLength={100}
            placeholder="Deluxe King"
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </label>
        <label className="field field--inline">
          Sleeps (maximum guests)
          <input
            type="number"
            min={1}
            max={50}
            required
            value={form.max}
            onChange={(e) => setForm({ ...form, max: e.target.value })}
          />
        </label>
        <div className="actions">
          <button type="submit">Add room type</button>
        </div>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------- rooms

function Rooms(props: Section0 & { types: readonly RoomType[]; rooms: readonly Room[] }) {
  const auth = { token: props.token };
  const activeTypes = props.types.filter((t) => t.status === 'active');
  const [filter, setFilter] = useState('');
  const [form, setForm] = useState({ type: '', numbers: '', floor: '' });
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState({ type: '', floor: '' });
  const [result, setResult] = useState<string | null>(null);
  const typeOf = (id: string) => props.types.find((t) => t.id === id);
  const shown = props.rooms.filter((r) => filter === '' || r.room_type_id === filter);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    setResult(null);
    const type = form.type === '' ? activeTypes[0]?.id : form.type;
    if (type === undefined) return;
    const parsed = parseRoomNumbers(form.numbers);
    if ('error' in parsed) {
      setResult(parsed.error);
      return;
    }
    const failures: string[] = [];
    let created = 0;
    for (const number of parsed.numbers) {
      try {
        await apiFetch(props.baseUrl, `${props.prefix}/rooms`, {
          ...auth,
          method: 'POST',
          body: {
            room_type_id: type,
            number,
            floor: form.floor.trim() === '' ? null : form.floor.trim(),
          },
        });
        created += 1;
      } catch (e) {
        failures.push(`${number}: ${describe(e)}`);
        if (e instanceof ApiError && e.status === 403) break;
      }
    }
    await props.run(
      () => Promise.resolve(),
      failures.length === 0
        ? `${created} room${created === 1 ? '' : 's'} added.`
        : `${created} added, ${failures.length} not added: ${failures.slice(0, 5).join('; ')}`,
    );
    if (failures.length === 0) setForm({ ...form, numbers: '' });
  };
  const save = (r: Room) =>
    props
      .run(
        () =>
          apiFetch(props.baseUrl, `${props.prefix}/rooms/${r.id}`, {
            ...auth,
            method: 'PATCH',
            ifMatch: r.version,
            body: {
              room_type_id: draft.type,
              floor: draft.floor.trim() === '' ? null : draft.floor.trim(),
            },
          }),
        `Room ${r.number} updated.`,
      )
      .then((ok) => ok && setEditing(null));
  const setStatus = (r: Room) =>
    props.run(
      () =>
        apiFetch(props.baseUrl, `${props.prefix}/rooms/${r.id}`, {
          ...auth,
          method: 'PATCH',
          ifMatch: r.version,
          body: { status: r.status === 'active' ? 'inactive' : 'active' },
        }),
      r.status === 'active'
        ? `Room ${r.number} is out of the inventory.`
        : `Room ${r.number} is back in the inventory.`,
    );

  return (
    <section className="panel" aria-labelledby="rooms-heading">
      <h2 id="rooms-heading">Rooms</h2>
      <div className="filters">
        <label className="field field--inline">
          Show room type
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">All ({props.rooms.length})</option>
            {props.types.map((t) => (
              <option key={t.id} value={t.id}>
                {t.code} ({props.rooms.filter((r) => r.room_type_id === t.id).length})
              </option>
            ))}
          </select>
        </label>
      </div>
      {shown.length === 0 ? (
        <p className="muted">No rooms{filter === '' ? ' yet' : ' of this type'}.</p>
      ) : (
        <table aria-label="Rooms">
          <thead>
            <tr>
              <th>Room</th>
              <th>Type</th>
              <th>Floor</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id}>
                <td>{r.number}</td>
                {editing === r.id ? (
                  <>
                    <td>
                      <select
                        aria-label={`Type of room ${r.number}`}
                        value={draft.type}
                        onChange={(e) => setDraft({ ...draft, type: e.target.value })}
                      >
                        {activeTypes.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.code}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td>
                      <input
                        aria-label={`Floor of room ${r.number}`}
                        value={draft.floor}
                        maxLength={20}
                        onChange={(e) => setDraft({ ...draft, floor: e.target.value })}
                      />
                    </td>
                  </>
                ) : (
                  <>
                    <td>{typeOf(r.room_type_id)?.code ?? '—'}</td>
                    <td>{r.floor ?? '—'}</td>
                  </>
                )}
                <td>
                  <span className={`badge badge--${r.status}`}>{r.status}</span>
                </td>
                <td>
                  <div className="actions">
                    {editing === r.id ? (
                      <>
                        <button type="button" onClick={() => void save(r)}>
                          Save room {r.number}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => setEditing(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => {
                            setEditing(r.id);
                            setDraft({ type: r.room_type_id, floor: r.floor ?? '' });
                          }}
                        >
                          Edit room {r.number}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => void setStatus(r)}
                        >
                          {r.status === 'active' ? 'Remove' : 'Restore'} room {r.number}
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h2>Add rooms</h2>
      {activeTypes.length === 0 ? (
        <p className="muted">Add an active room type first.</p>
      ) : (
        <form className="filters" onSubmit={(e) => void add(e)} aria-label="Add rooms">
          <label className="field field--inline">
            Room type
            <select
              value={form.type === '' ? (activeTypes[0]?.id ?? '') : form.type}
              onChange={(e) => setForm({ ...form, type: e.target.value })}
            >
              {activeTypes.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.code} {t.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Room numbers
            <input
              value={form.numbers}
              required
              placeholder="101, 102, 110-115"
              onChange={(e) => setForm({ ...form, numbers: e.target.value })}
            />
          </label>
          <label className="field field--inline">
            Floor (optional)
            <input
              value={form.floor}
              maxLength={20}
              onChange={(e) => setForm({ ...form, floor: e.target.value })}
            />
          </label>
          <div className="actions">
            <button type="submit">Add rooms</button>
          </div>
        </form>
      )}
      {result !== null && (
        <p className="error" role="alert">
          {result}
        </p>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- rate plans

function RatePlans(props: Section0 & { plans: readonly RatePlan[]; currency: string }) {
  const auth = { token: props.token };
  const [form, setForm] = useState({ code: '', name: '', currency: '' });
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const currency = form.currency !== '' ? form.currency : props.currency;

  const add = async (event: FormEvent) => {
    event.preventDefault();
    const ok = await props.run(
      () =>
        apiFetch(props.baseUrl, `${props.prefix}/rate-plans`, {
          ...auth,
          method: 'POST',
          body: {
            code: form.code.trim().toUpperCase(),
            name: form.name.trim(),
            currency: currency.trim().toUpperCase(),
          },
        }),
      `Rate plan ${form.code.trim().toUpperCase()} added. Set its rates under Rates and restrictions.`,
    );
    if (ok) setForm({ code: '', name: '', currency: '' });
  };
  const save = (p: RatePlan) =>
    props
      .run(
        () =>
          apiFetch(props.baseUrl, `${props.prefix}/rate-plans/${p.id}`, {
            ...auth,
            method: 'PATCH',
            ifMatch: p.version,
            body: { name: name.trim() },
          }),
        `Rate plan ${p.code} updated.`,
      )
      .then((ok) => ok && setEditing(null));
  const setStatus = (p: RatePlan) =>
    props.run(
      () =>
        apiFetch(props.baseUrl, `${props.prefix}/rate-plans/${p.id}`, {
          ...auth,
          method: 'PATCH',
          ifMatch: p.version,
          body: { status: p.status === 'active' ? 'inactive' : 'active' },
        }),
      p.status === 'active' ? `${p.code} is no longer offered.` : `${p.code} is offered again.`,
    );

  return (
    <section className="panel" aria-labelledby="plans-heading">
      <h2 id="plans-heading">Rate plans</h2>
      {props.plans.length === 0 ? (
        <p className="muted">No rate plans yet. A rate plan is needed before reservations.</p>
      ) : (
        <table aria-label="Rate plans">
          <thead>
            <tr>
              <th>Code</th>
              <th>Name</th>
              <th>Currency</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {props.plans.map((p) => (
              <tr key={p.id}>
                <td>{p.code}</td>
                <td>
                  {editing === p.id ? (
                    <input
                      aria-label={`Name of plan ${p.code}`}
                      value={name}
                      maxLength={100}
                      onChange={(e) => setName(e.target.value)}
                    />
                  ) : (
                    p.name
                  )}
                </td>
                <td>{p.currency}</td>
                <td>
                  <span className={`badge badge--${p.status}`}>{p.status}</span>
                </td>
                <td>
                  <div className="actions">
                    {editing === p.id ? (
                      <>
                        <button type="button" onClick={() => void save(p)}>
                          Save plan {p.code}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => setEditing(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => {
                            setEditing(p.id);
                            setName(p.name);
                          }}
                        >
                          Rename plan {p.code}
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          onClick={() => void setStatus(p)}
                        >
                          {p.status === 'active' ? 'Deactivate' : 'Activate'} plan {p.code}
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <h2>Add a rate plan</h2>
      <form className="filters" onSubmit={(e) => void add(e)} aria-label="Add rate plan">
        <label className="field field--inline">
          Plan code
          <input
            value={form.code}
            required
            maxLength={16}
            placeholder="BAR"
            onChange={(e) => setForm({ ...form, code: e.target.value })}
          />
        </label>
        <label className="field">
          Plan name
          <input
            value={form.name}
            required
            maxLength={100}
            placeholder="Best available rate"
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </label>
        <label className="field field--inline">
          Currency
          <input
            value={currency}
            required
            maxLength={3}
            pattern="[A-Za-z]{3}"
            onChange={(e) => setForm({ ...form, currency: e.target.value })}
          />
        </label>
        <div className="actions">
          <button type="submit">Add rate plan</button>
        </div>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------- rates and restrictions

function Rates(props: Section0 & { types: readonly RoomType[]; plans: readonly RatePlan[] }) {
  const auth = { token: props.token };
  const activePlans = props.plans.filter((p) => p.status === 'active');
  const activeTypes = props.types.filter((t) => t.status === 'active');
  const [planId, setPlanId] = useState('');
  const [typeId, setTypeId] = useState('');
  const plan = activePlans.find((p) => p.id === planId) ?? activePlans[0];
  const type = activeTypes.find((t) => t.id === typeId) ?? activeTypes[0];
  const [from, setFrom] = useState(props.businessDate);
  const [last, setLast] = useState(plusDays(props.businessDate, 29));
  const [days, setDays] = useState<readonly number[]>([0, 1, 2, 3, 4, 5, 6]);
  const [amount, setAmount] = useState('');
  const [restr, setRestr] = useState({ min: '', max: '', cta: false, stop: false });
  const [calendarFrom, setCalendarFrom] = useState(props.businessDate);
  const [nights, setNights] = useState<readonly Night[] | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const loadCalendar = useCallback(() => {
    if (plan === undefined || type === undefined) return;
    apiFetch<{ data: { nights: Night[] }[] }>(
      props.baseUrl,
      `${props.prefix}/availability?arrival=${calendarFrom}&departure=${plusDays(calendarFrom, 28)}` +
        `&room_type_id=${type.id}&rate_plan_id=${plan.id}`,
      auth,
    )
      .then((r) => setNights(r.data[0]?.nights ?? []))
      .catch(() => setNights([]));
  }, [props.baseUrl, props.token, props.prefix, calendarFrom, plan?.id, type?.id]);
  useEffect(loadCalendar, [loadCalendar]);

  if (plan === undefined || type === undefined)
    return (
      <section className="panel">
        <h2>Rates and restrictions</h2>
        <p className="muted">Add at least one active room type and one active rate plan first.</p>
      </section>
    );

  const period = (): { from: string; to: string; weekdays?: number[] } | null => {
    setFormError(null);
    if (last < from) {
      setFormError('The last night is before the first night.');
      return null;
    }
    return {
      from,
      to: plusDays(last, 1), // the API's end is exclusive; the screen's "last night" is inclusive
      ...(days.length < 7 ? { weekdays: [...days] } : {}),
    };
  };
  const applyRate = async (event: FormEvent) => {
    event.preventDefault();
    const p = period();
    if (p === null) return;
    if (!AMOUNT.test(amount.trim())) {
      setFormError('Enter the nightly rate as a number, for example 6500 or 6500.50.');
      return;
    }
    if (days.length === 0) {
      setFormError('Choose at least one day of the week.');
      return;
    }
    const ok = await props.run(
      () =>
        apiFetch(props.baseUrl, `${props.prefix}/rates`, {
          ...auth,
          method: 'PUT',
          body: { rate_plan_id: plan.id, room_type_id: type.id, amount: amount.trim(), ...p },
        }),
      `Rate ${plan.currency} ${amount.trim()} set for ${type.code} on ${plan.code}, ${from} to ${last}.`,
    );
    if (ok) loadCalendar();
  };
  const applyRestrictions = async (event: FormEvent) => {
    event.preventDefault();
    const p = period();
    if (p === null) return;
    if (days.length === 0) {
      setFormError('Choose at least one day of the week.');
      return;
    }
    const min = restr.min.trim() === '' ? null : Number(restr.min);
    const max = restr.max.trim() === '' ? null : Number(restr.max);
    if (
      (min !== null && (!Number.isInteger(min) || min < 1)) ||
      (max !== null && (!Number.isInteger(max) || max < 1))
    ) {
      setFormError('Minimum and maximum stay are whole numbers of nights, or empty for none.');
      return;
    }
    if (min !== null && max !== null && min > max) {
      setFormError('The minimum stay cannot exceed the maximum stay.');
      return;
    }
    const ok = await props.run(
      () =>
        apiFetch(props.baseUrl, `${props.prefix}/restrictions`, {
          ...auth,
          method: 'PUT',
          body: {
            rate_plan_id: plan.id,
            room_type_id: type.id,
            min_stay: min,
            max_stay: max,
            closed_to_arrival: restr.cta,
            stop_sell: restr.stop,
            ...p,
          },
        }),
      `Restrictions set for ${type.code} on ${plan.code}, ${from} to ${last}.`,
    );
    if (ok) loadCalendar();
  };
  const toggleDay = (d: number, on: boolean) =>
    setDays(on ? [...days, d] : days.filter((x) => x !== d));

  return (
    <div className="stack">
      <section className="panel" aria-labelledby="rates-heading">
        <h2 id="rates-heading">Rates and restrictions</h2>
        <div className="filters">
          <label className="field">
            Rate plan
            <select value={plan.id} onChange={(e) => setPlanId(e.target.value)}>
              {activePlans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.code} {p.name} ({p.currency})
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Room type
            <select value={type.id} onChange={(e) => setTypeId(e.target.value)}>
              {activeTypes.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.code} {t.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field field--inline">
            First night
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="field field--inline">
            Last night
            <input type="date" value={last} onChange={(e) => setLast(e.target.value)} />
          </label>
        </div>
        <fieldset className="field">
          <legend>Apply on these days of the week</legend>
          <div className="actions">
            {WEEKDAYS.map(([d, label]) => (
              <label key={d}>
                <input
                  type="checkbox"
                  checked={days.includes(d)}
                  onChange={(e) => toggleDay(d, e.target.checked)}
                />{' '}
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        {formError !== null && (
          <p className="error" role="alert">
            {formError}
          </p>
        )}
        <div className="columns">
          <form className="form" onSubmit={(e) => void applyRate(e)} aria-label="Set rate">
            <h2>Nightly rate</h2>
            <label className="field">
              Rate per night ({plan.currency})
              <input
                value={amount}
                inputMode="decimal"
                placeholder="6500"
                onChange={(e) => setAmount(e.target.value)}
              />
            </label>
            <div className="actions">
              <button type="submit">Apply rate</button>
            </div>
          </form>
          <form
            className="form"
            onSubmit={(e) => void applyRestrictions(e)}
            aria-label="Set restrictions"
          >
            <h2>Stay restrictions</h2>
            <label className="field">
              Minimum stay (nights)
              <input
                value={restr.min}
                inputMode="numeric"
                placeholder="none"
                onChange={(e) => setRestr({ ...restr, min: e.target.value })}
              />
            </label>
            <label className="field">
              Maximum stay (nights)
              <input
                value={restr.max}
                inputMode="numeric"
                placeholder="none"
                onChange={(e) => setRestr({ ...restr, max: e.target.value })}
              />
            </label>
            <label>
              <input
                type="checkbox"
                checked={restr.cta}
                onChange={(e) => setRestr({ ...restr, cta: e.target.checked })}
              />{' '}
              Closed to arrival
            </label>
            <label>
              <input
                type="checkbox"
                checked={restr.stop}
                onChange={(e) => setRestr({ ...restr, stop: e.target.checked })}
              />{' '}
              Stop sell
            </label>
            <p className="muted">
              These values replace the restrictions on the selected nights; empty clears them.
            </p>
            <div className="actions">
              <button type="submit">Apply restrictions</button>
            </div>
          </form>
        </div>
      </section>
      <section className="panel" aria-labelledby="calendar-heading">
        <div className="page-header">
          <h2 id="calendar-heading">
            Calendar: {type.code} on {plan.code}
          </h2>
          <label className="field field--inline">
            From
            <input
              type="date"
              value={calendarFrom}
              onChange={(e) => e.target.value !== '' && setCalendarFrom(e.target.value)}
            />
          </label>
        </div>
        {nights === null ? (
          <p className="muted">Loading…</p>
        ) : nights.length === 0 ? (
          <p className="muted">No data for this period.</p>
        ) : (
          <table aria-label="Rate calendar">
            <thead>
              <tr>
                <th>Date</th>
                <th>Rate</th>
                <th>Min stay</th>
                <th>Max stay</th>
                <th>Closed to arrival</th>
                <th>Stop sell</th>
                <th>Free / rooms</th>
              </tr>
            </thead>
            <tbody>
              {nights.map((n) => (
                <tr key={n.date}>
                  <td>
                    {weekdayName(n.date)} {n.date}
                  </td>
                  <td>
                    {n.rate === null ? (
                      <span className="muted">not set</span>
                    ) : (
                      `${plan.currency} ${Number(n.rate).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                    )}
                  </td>
                  <td>{n.min_stay ?? '—'}</td>
                  <td>{n.max_stay ?? '—'}</td>
                  <td>{n.closed_to_arrival ? 'yes' : '—'}</td>
                  <td>{n.stop_sell ? 'yes' : '—'}</td>
                  <td>
                    {n.available} / {n.total}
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
