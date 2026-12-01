import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, apiFetch } from '../api/client';

/**
 * Folio and payments for one checked-in reservation (F1, M5): postings, balance, manual charges and
 * allowances, reversals, offline payments, refunds and closing. Payments recorded in M5 appear as
 * folio postings once the worker has processed them (a few seconds).
 */
interface Props {
  readonly baseUrl: string;
  readonly token: string;
  readonly organizationId: string;
  readonly propertyId: string;
  readonly reservationId: string;
}
interface Posting {
  readonly id: string;
  readonly kind: string;
  readonly description: string;
  readonly amount: string;
  readonly business_date: string;
  readonly corrected: boolean;
}
interface Folio {
  readonly id: string;
  readonly status: 'open' | 'closed';
  readonly currency: string;
  readonly version: number;
  readonly postings: readonly Posting[];
  readonly summary: {
    readonly charges: string;
    readonly allowances: string;
    readonly payments: string;
    readonly balance: string;
  };
}
interface Payment {
  readonly id: string;
  readonly method: string;
  readonly amount: string;
  readonly refunded_amount: string;
  readonly status: string;
  readonly reference: string | null;
}

const MESSAGES: Readonly<Record<string, string>> = {
  'payment.exceeds_balance': 'The payment is more than the amount still owed on the folio.',
  'reservation.arrival_in_past': 'An arrival cannot be changed to a date before today.',
};
const describe = (e: unknown) =>
  e instanceof ApiError
    ? (MESSAGES[e.code] ?? `${e.code} (${e.status})`)
    : 'The API could not be reached.';
const money = (amount: string, currency: string) =>
  `${currency} ${Number(amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function FolioPanel(props: Props) {
  const prefix = `/v1/organizations/${props.organizationId}/properties/${props.propertyId}`;
  const [folio, setFolio] = useState<Folio | null>(null);
  const [payments, setPayments] = useState<readonly Payment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [charge, setCharge] = useState({ kind: 'charge', description: '', amount: '', reason: '' });
  const [payment, setPayment] = useState({ method: 'cash', amount: '', reference: '' });

  const load = useCallback(() => {
    apiFetch<Folio>(props.baseUrl, `${prefix}/reservations/${props.reservationId}/folio`, {
      token: props.token,
    })
      .then((f) => {
        setFolio(f);
        return apiFetch<{ payments: Payment[] }>(
          props.baseUrl,
          `${prefix}/folios/${f.id}/payments`,
          { token: props.token },
        );
      })
      .then((p) => setPayments(p.payments))
      .catch((e: unknown) => setError(describe(e)));
  }, [props.baseUrl, props.token, props.reservationId, prefix]);
  useEffect(load, [load]);

  const run = (work: Promise<unknown>, after?: () => void) => {
    setBusy(true);
    setError(null);
    work
      .then(() => {
        after?.();
        load();
        // Payment postings are added by the worker from payment events: refresh once more shortly.
        for (const ms of [1500, 4000, 9000]) setTimeout(load, ms);
      })
      .catch((e: unknown) => setError(describe(e)))
      .finally(() => setBusy(false));
  };
  if (folio === null)
    return error === null ? (
      <p className="muted">Loading folio…</p>
    ) : (
      <p className="error">{error}</p>
    );
  const open = folio.status === 'open';
  const post = (event: FormEvent) => {
    event.preventDefault();
    run(
      apiFetch(props.baseUrl, `${prefix}/folios/${folio.id}/postings`, {
        token: props.token,
        method: 'POST',
        body: {
          kind: charge.kind,
          description: charge.description,
          amount: charge.amount,
          reason: charge.reason === '' ? null : charge.reason,
        },
      }),
      () => setCharge({ kind: 'charge', description: '', amount: '', reason: '' }),
    );
  };
  const pay = (event: FormEvent) => {
    event.preventDefault();
    run(
      apiFetch(props.baseUrl, `${prefix}/folios/${folio.id}/payments`, {
        token: props.token,
        method: 'POST',
        body: {
          method: payment.method,
          amount: payment.amount,
          reference: payment.reference === '' ? null : payment.reference,
        },
      }),
      () => setPayment({ method: 'cash', amount: '', reference: '' }),
    );
  };
  const reverse = (posting: Posting) => {
    const reason = window.prompt(`Reason for reversing "${posting.description}"`);
    if (reason)
      run(
        apiFetch(props.baseUrl, `${prefix}/folios/${folio.id}/postings/${posting.id}/reverse`, {
          token: props.token,
          method: 'POST',
          body: { reason },
        }),
      );
  };
  const refund = (p: Payment) => {
    const amount = window.prompt('Amount to refund', p.amount);
    const reason = amount ? window.prompt('Reason for the refund') : null;
    if (amount && reason)
      run(
        apiFetch(props.baseUrl, `${prefix}/payments/${p.id}/refunds`, {
          token: props.token,
          method: 'POST',
          body: { amount, reason },
        }),
      );
  };

  return (
    <section className="stack" aria-labelledby="folio-heading">
      <h2 id="folio-heading">
        Folio{' '}
        <span className={`badge badge--${folio.status === 'open' ? 'active' : 'checked_out'}`}>
          {folio.status}
        </span>
      </h2>
      <table aria-label="Folio postings">
        <thead>
          <tr>
            <th>Date</th>
            <th>Description</th>
            <th>Amount</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {folio.postings.map((p) => (
            <tr key={p.id}>
              <td>{p.business_date}</td>
              <td>
                {p.description}
                {p.corrected ? <span className="muted"> (corrected)</span> : null}
              </td>
              <td>{money(p.amount, folio.currency)}</td>
              <td>
                {open &&
                  !p.corrected &&
                  ['room_charge', 'charge', 'allowance'].includes(p.kind) && (
                    <button
                      type="button"
                      className="link"
                      disabled={busy}
                      onClick={() => reverse(p)}
                    >
                      Reverse
                    </button>
                  )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <dl className="kv">
        <dt>Charges</dt>
        <dd>{money(folio.summary.charges, folio.currency)}</dd>
        <dt>Allowances</dt>
        <dd>{money(folio.summary.allowances, folio.currency)}</dd>
        <dt>Payments</dt>
        <dd>{money(folio.summary.payments, folio.currency)}</dd>
        <dt>Balance</dt>
        <dd>
          <strong>{money(folio.summary.balance, folio.currency)}</strong>
        </dd>
      </dl>
      {open && (
        <div className="columns">
          <form onSubmit={post} aria-label="Add posting">
            <label className="field">
              Posting
              <select
                value={charge.kind}
                onChange={(e) => setCharge({ ...charge, kind: e.target.value })}
              >
                <option value="charge">Charge</option>
                <option value="allowance">Allowance (discount)</option>
              </select>
            </label>
            <label className="field">
              Description
              <input
                value={charge.description}
                required
                maxLength={200}
                onChange={(e) => setCharge({ ...charge, description: e.target.value })}
              />
            </label>
            <label className="field">
              Amount ({folio.currency})
              <input
                value={charge.amount}
                required
                inputMode="decimal"
                pattern="\d+(\.\d{1,4})?"
                onChange={(e) => setCharge({ ...charge, amount: e.target.value })}
              />
            </label>
            {charge.kind === 'allowance' && (
              <label className="field">
                Reason
                <input
                  value={charge.reason}
                  required
                  onChange={(e) => setCharge({ ...charge, reason: e.target.value })}
                />
              </label>
            )}
            <div className="actions">
              <button type="submit" className="secondary" disabled={busy}>
                Post
              </button>
            </div>
          </form>
          <form onSubmit={pay} aria-label="Record payment">
            <label className="field">
              Payment method
              <select
                value={payment.method}
                onChange={(e) => setPayment({ ...payment, method: e.target.value })}
              >
                <option value="cash">Cash</option>
                <option value="card_terminal">Card terminal</option>
                <option value="bank_transfer">Bank transfer</option>
              </select>
            </label>
            <label className="field">
              Payment amount ({folio.currency})
              <input
                value={payment.amount}
                required
                inputMode="decimal"
                pattern="\d+(\.\d{1,2})?"
                onChange={(e) => setPayment({ ...payment, amount: e.target.value })}
              />
            </label>
            <label className="field">
              Reference (receipt or slip)
              <input
                value={payment.reference}
                maxLength={100}
                onChange={(e) => setPayment({ ...payment, reference: e.target.value })}
              />
            </label>
            <div className="actions">
              <button type="submit" disabled={busy}>
                Record payment
              </button>
            </div>
          </form>
        </div>
      )}
      {payments.length > 0 && (
        <table aria-label="Payments">
          <thead>
            <tr>
              <th>Method</th>
              <th>Amount</th>
              <th>Refunded</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {payments.map((p) => (
              <tr key={p.id}>
                <td>
                  {p.method.replace('_', ' ')}
                  {p.reference !== null ? <span className="muted"> {p.reference}</span> : null}
                </td>
                <td>{money(p.amount, folio.currency)}</td>
                <td>{money(p.refunded_amount, folio.currency)}</td>
                <td>{p.status}</td>
                <td>
                  {p.status === 'captured' && Number(p.refunded_amount) < Number(p.amount) && (
                    <button
                      type="button"
                      className="link"
                      disabled={busy}
                      onClick={() => refund(p)}
                    >
                      Refund
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {open && Number(folio.summary.balance) === 0 && (
        <div className="actions">
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() =>
              run(
                apiFetch(props.baseUrl, `${prefix}/folios/${folio.id}/close`, {
                  token: props.token,
                  method: 'POST',
                  ifMatch: folio.version,
                }),
              )
            }
          >
            Close folio
          </button>
        </div>
      )}
      {error !== null && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
