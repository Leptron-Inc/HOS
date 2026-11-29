import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, apiFetch } from '../api/client';

/**
 * Housekeeping (O2): room status board, the day's tasks (checkout tasks arrive from check-outs,
 * stayovers are generated for in-house rooms, deep cleans are created here), work and inspection
 * actions, and lost and found. Everything shown comes from the API.
 */
interface Props {
  readonly baseUrl: string;
  readonly token: string;
  readonly organizationId: string;
  readonly propertyId: string;
  readonly businessDate: string;
}
interface Room {
  readonly id: string;
  readonly number: string;
  readonly status: string;
}
interface Task {
  readonly id: string;
  readonly room_id: string;
  readonly kind: string;
  readonly business_date: string;
  readonly status: string;
  readonly assigned_to: string | null;
  readonly notes: string | null;
  readonly version: number;
}
interface Item {
  readonly id: string;
  readonly room_id: string | null;
  readonly location: string | null;
  readonly description: string;
  readonly status: string;
  readonly found_at: string;
  readonly version: number;
}
interface User {
  readonly id: string;
  readonly display_name: string;
}

const describe = (e: unknown) =>
  e instanceof ApiError ? `${e.code} (${e.status})` : 'The API could not be reached.';
const label = (v: string) => v.replaceAll('_', ' ');

export function HousekeepingPanel(props: Props) {
  const prefix = `/v1/organizations/${props.organizationId}/properties/${props.propertyId}`;
  const auth = { token: props.token };
  const [date, setDate] = useState(props.businessDate);
  const [rooms, setRooms] = useState<readonly Room[]>([]);
  const [statuses, setStatuses] = useState<ReadonlyMap<string, string>>(new Map());
  const [tasks, setTasks] = useState<readonly Task[]>([]);
  const [items, setItems] = useState<readonly Item[]>([]);
  const [users, setUsers] = useState<readonly User[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deep, setDeep] = useState('');
  const [item, setItem] = useState({ room_id: '', location: '', description: '' });

  const load = useCallback(() => {
    Promise.all([
      apiFetch<{ data: Room[] }>(props.baseUrl, `${prefix}/rooms`, auth),
      apiFetch<{ statuses: { room_id: string; status: string }[]; tasks: Task[] }>(
        props.baseUrl,
        `${prefix}/housekeeping/board?date=${date}`,
        auth,
      ),
      apiFetch<{ data: Item[] }>(props.baseUrl, `${prefix}/lost-and-found?status=stored`, auth),
    ])
      .then(([r, b, l]) => {
        setRooms(r.data.filter((x) => x.status === 'active'));
        setStatuses(new Map(b.statuses.map((s) => [s.room_id, s.status])));
        setTasks(b.tasks);
        setItems(l.data);
      })
      .catch((e: unknown) => setError(describe(e)));
    // Staff list for assignment needs user-read permission; without it, assignment is hidden.
    apiFetch<{ data: User[] }>(
      props.baseUrl,
      `/v1/organizations/${props.organizationId}/users`,
      auth,
    )
      .then((u) => setUsers(u.data))
      .catch(() => setUsers([]));
  }, [props.baseUrl, props.token, prefix, date, props.organizationId]);
  useEffect(load, [load]);

  const run = (
    path: string,
    init: { method: 'POST' | 'PUT'; body?: unknown; ifMatch?: number },
  ) => {
    setBusy(true);
    setError(null);
    apiFetch(props.baseUrl, `${prefix}${path}`, { ...auth, ...init })
      .then(load)
      .catch((e: unknown) => setError(describe(e)))
      .finally(() => setBusy(false));
  };
  const number = (roomId: string | null) => rooms.find((r) => r.id === roomId)?.number ?? '—';
  const who = (id: string | null) =>
    id === null ? 'unassigned' : (users.find((u) => u.id === id)?.display_name ?? 'assigned');
  const createDeep = (event: FormEvent) => {
    event.preventDefault();
    run('/housekeeping/tasks', {
      method: 'POST',
      body: { room_id: deep, kind: 'deep_clean', business_date: date },
    });
  };
  const logItem = (event: FormEvent) => {
    event.preventDefault();
    run('/lost-and-found', {
      method: 'POST',
      body: {
        room_id: item.room_id === '' ? null : item.room_id,
        location: item.location === '' ? null : item.location,
        description: item.description,
      },
    });
    setItem({ room_id: '', location: '', description: '' });
  };

  return (
    <div className="stack">
      <div className="filters">
        <label className="field field--inline">
          Date
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
        <div className="actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => run('/housekeeping/stayover-tasks', { method: 'POST', body: { date } })}
          >
            Generate stayover tasks
          </button>
        </div>
      </div>
      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}

      <h2>Rooms</h2>
      <table aria-label="Room status">
        <thead>
          <tr>
            <th>Room</th>
            <th>Status</th>
            <th>Set status</th>
          </tr>
        </thead>
        <tbody>
          {rooms.map((r) => {
            const status = statuses.get(r.id) ?? 'clean';
            return (
              <tr key={r.id}>
                <td>{r.number}</td>
                <td>
                  <span className={`badge badge--hk-${status}`}>{status}</span>
                </td>
                <td>
                  <select
                    aria-label={`Status of room ${r.number}`}
                    value={status}
                    disabled={busy}
                    onChange={(e) =>
                      run(`/housekeeping/room-status/${r.id}`, {
                        method: 'PUT',
                        body: { status: e.target.value },
                      })
                    }
                  >
                    <option value="dirty">dirty</option>
                    <option value="clean">clean</option>
                    <option value="inspected">inspected</option>
                  </select>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <h2>Tasks</h2>
      {tasks.length === 0 ? (
        <p className="muted">No tasks for this date.</p>
      ) : (
        <table aria-label="Housekeeping tasks">
          <thead>
            <tr>
              <th>Room</th>
              <th>Task</th>
              <th>Status</th>
              <th>Assigned</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tasks.map((t) => (
              <tr key={t.id}>
                <td>{number(t.room_id)}</td>
                <td>
                  {label(t.kind)} <span className="muted">{t.business_date}</span>
                </td>
                <td>{label(t.status)}</td>
                <td>
                  {users.length > 0 && (t.status === 'open' || t.status === 'in_progress') ? (
                    <select
                      aria-label={`Assign task in room ${number(t.room_id)}`}
                      value={t.assigned_to ?? ''}
                      disabled={busy}
                      onChange={(e) =>
                        run(`/housekeeping/tasks/${t.id}/assign`, {
                          method: 'POST',
                          body: { assigned_to: e.target.value === '' ? null : e.target.value },
                          ifMatch: t.version,
                        })
                      }
                    >
                      <option value="">unassigned</option>
                      {users.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.display_name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    who(t.assigned_to)
                  )}
                </td>
                <td className="actions">
                  {t.status === 'open' && (
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() =>
                        run(`/housekeeping/tasks/${t.id}/start`, {
                          method: 'POST',
                          ifMatch: t.version,
                        })
                      }
                    >
                      Start
                    </button>
                  )}
                  {(t.status === 'open' || t.status === 'in_progress') && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        run(`/housekeeping/tasks/${t.id}/complete`, {
                          method: 'POST',
                          body: {},
                          ifMatch: t.version,
                        })
                      }
                    >
                      Complete
                    </button>
                  )}
                  {t.status === 'completed' && (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          run(`/housekeeping/tasks/${t.id}/inspect`, {
                            method: 'POST',
                            body: { result: 'approved' },
                            ifMatch: t.version,
                          })
                        }
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        onClick={() => {
                          const notes = window.prompt('What needs redoing?');
                          if (notes)
                            run(`/housekeeping/tasks/${t.id}/inspect`, {
                              method: 'POST',
                              body: { result: 'rejected', notes },
                              ifMatch: t.version,
                            });
                        }}
                      >
                        Send back
                      </button>
                    </>
                  )}
                  {(t.status === 'open' || t.status === 'in_progress') && (
                    <button
                      type="button"
                      className="link"
                      disabled={busy}
                      onClick={() =>
                        run(`/housekeeping/tasks/${t.id}/cancel`, {
                          method: 'POST',
                          ifMatch: t.version,
                        })
                      }
                    >
                      Cancel
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <form className="filters" onSubmit={createDeep} aria-label="New deep clean">
        <label className="field">
          Deep clean room
          <select value={deep} required onChange={(e) => setDeep(e.target.value)}>
            <option value="">Choose a room</option>
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                {r.number}
              </option>
            ))}
          </select>
        </label>
        <div className="actions">
          <button type="submit" className="secondary" disabled={busy}>
            Add deep clean
          </button>
        </div>
      </form>

      <h2>Lost and found</h2>
      <form className="filters" onSubmit={logItem} aria-label="Log lost item">
        <label className="field">
          Found in room
          <select
            value={item.room_id}
            onChange={(e) => setItem({ ...item, room_id: e.target.value })}
          >
            <option value="">(not a room)</option>
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                {r.number}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Other location
          <input
            value={item.location}
            maxLength={100}
            onChange={(e) => setItem({ ...item, location: e.target.value })}
          />
        </label>
        <label className="field">
          Item
          <input
            value={item.description}
            required
            maxLength={500}
            onChange={(e) => setItem({ ...item, description: e.target.value })}
          />
        </label>
        <div className="actions">
          <button type="submit" className="secondary" disabled={busy}>
            Log item
          </button>
        </div>
      </form>
      {items.length === 0 ? (
        <p className="muted">No items in storage.</p>
      ) : (
        <ul className="plain">
          {items.map((i) => (
            <li key={i.id}>
              {i.description}{' '}
              <span className="muted">
                ({i.room_id !== null ? `room ${number(i.room_id)}` : i.location},{' '}
                {i.found_at.slice(0, 10)})
              </span>{' '}
              {(['returned', 'disposed'] as const).map((outcome) => (
                <button
                  key={outcome}
                  type="button"
                  className="link"
                  disabled={busy}
                  onClick={() => {
                    const note = window.prompt(
                      outcome === 'returned'
                        ? 'Returned to whom, and how?'
                        : 'How was it disposed of?',
                    );
                    if (note)
                      run(`/lost-and-found/${i.id}/resolve`, {
                        method: 'POST',
                        body: { outcome, note },
                        ifMatch: i.version,
                      });
                  }}
                >
                  {outcome === 'returned' ? 'Mark returned' : 'Mark disposed'}
                </button>
              ))}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
