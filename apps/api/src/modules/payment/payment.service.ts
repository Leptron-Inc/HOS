import {
  appendAudit,
  currentContext,
  IdempotencyKeyReuseError,
  isUniqueViolation,
  postingGate,
  lockResource,
  NotFoundError,
  publishEvent,
  StateConflictError,
  uuidv5,
  uuidv7,
  ValidationError,
  type IdempotencyStore,
  type IdempotentRequest,
  type Selectable,
  type TenantDatabase,
  type TenantTx,
  type WriteResult,
} from '../../kernel/public.js';
import type { FolioService } from '../folio/public/index.js';
import { requirePermission } from '../iam/public/authorizer.js';
import { PAYMENT_MANIFEST, type PaymentMethod, type PaymentTables } from './payment.manifest.js';
import { PaymentProviderError, toMinorUnits, type PaymentProvider } from './providers.js';
import {
  PaymentCaptured,
  PaymentFailed,
  PaymentRefunded,
  type OnlinePaymentStart,
  type PaymentView,
  type RefundView,
} from './public/contracts.js';

type Tx = TenantTx<PaymentTables>;
type PaymentRow = Selectable<PaymentTables['app.pay_payment']>;
type RefundRow = Selectable<PaymentTables['app.pay_refund']>;

const NAMESPACE = '0b8e6c8a-2f0e-5c55-8d3e-3d1a9f6e2c71';
const SCALE = 10_000n;
/** An online payment still waiting for the guest counts against the folio's balance for this long. */
const PENDING_ONLINE_HOLD_MS = 24 * 60 * 60 * 1000;
const scaled = (v: string): bigint => {
  const [w = '0', f = ''] = v.split('.');
  return BigInt(w) * SCALE + BigInt(f.padEnd(4, '0').slice(0, 4));
};
const unscaled = (v: bigint): string =>
  `${(v / SCALE).toString()}.${(v % SCALE).toString().padStart(4, '0')}`;

export const paymentView = (p: PaymentRow): PaymentView => ({
  id: p.id,
  folio_id: p.folio_id,
  reservation_id: p.reservation_id,
  method: p.method,
  provider: p.provider,
  amount: p.amount,
  currency: p.currency,
  status: p.status,
  refunded_amount: p.refunded_amount,
  reference: p.reference,
  failure_code: p.failure_code,
  captured_at: p.captured_at?.toISOString() ?? null,
  version: p.version,
  created_at: p.created_at.toISOString(),
});
const refundView = (r: RefundRow): RefundView => ({
  id: r.id,
  payment_id: r.payment_id,
  amount: r.amount,
  currency: r.currency,
  status: r.status,
  reason: r.reason,
  failure_code: r.failure_code,
  created_at: r.created_at.toISOString(),
});

/**
 * M5 Payment Management (module map M5; D-011, D-022; SPEC_M5 draft). Provider-neutral: offline
 * payments are captured when recorded; online payments go through a PaymentProvider (hosted
 * checkout, server-side verification). F1 records folio postings from the published events
 * (§6.1: M5 is the single record of payments). Refunds reserve their amount on the payment in the
 * same transaction as the refund row, so the total refunded can never exceed the captured amount.
 */
export class PaymentService {
  private readonly providers: ReadonlyMap<string, PaymentProvider>;

  constructor(
    private readonly db: TenantDatabase,
    private readonly idempotency: IdempotencyStore,
    private readonly folios: FolioService,
    providers: readonly PaymentProvider[],
  ) {
    this.providers = new Map(providers.map((p) => [p.name, p]));
  }

  async listForFolio(
    propertyId: string,
    folioId: string,
  ): Promise<{ payments: PaymentView[]; refunds: RefundView[] }> {
    requirePermission('payment:read', { propertyId });
    return this.tx(async (tx) => {
      const payments = await tx.db
        .selectFrom('app.pay_payment')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('folio_id', '=', folioId)
        .orderBy('created_at')
        .limit(1000)
        .execute();
      const refunds =
        payments.length === 0
          ? []
          : await tx.db
              .selectFrom('app.pay_refund')
              .selectAll()
              .where('organization_id', '=', tx.context.tenant.organizationId)
              .where(
                'payment_id',
                'in',
                payments.map((p) => p.id),
              )
              .orderBy('created_at')
              .execute();
      return { payments: payments.map(paymentView), refunds: refunds.map(refundView) };
    });
  }

  /** Cash, card terminal or bank transfer: captured when recorded (module map M5 offline payments). */
  async recordOffline(
    propertyId: string,
    folioId: string,
    input: { method: Exclude<PaymentMethod, 'online'>; amount: string; reference: string | null },
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('payment:offline:record', { propertyId });
    const folio = await this.openFolio(propertyId, folioId);
    this.representable(input.amount, folio.currency);
    const calendarDate = await this.folios.propertyDate(propertyId, new Date());
    const payable = await this.folios.payableCharges(propertyId, folio.id);
    return this.tx((tx) =>
      this.idempotency.run(tx, PAYMENT_MANIFEST, request, async () => {
        // The posting gate: the authoritative business date from the database, never refused-by-cache.
        const businessDate = (await postingGate(tx, propertyId)) ?? calendarDate;
        await this.assertWithinOutstanding(tx, propertyId, folio.id, payable, input.amount);
        const row = await tx.db
          .insertInto('app.pay_payment')
          .values({
            id: uuidv7(),
            organization_id: tx.context.tenant.organizationId,
            property_id: propertyId,
            folio_id: folio.id,
            reservation_id: folio.reservation_id,
            method: input.method,
            amount: input.amount,
            currency: folio.currency,
            status: 'captured',
            reference: input.reference,
            captured_at: new Date(),
            business_date: businessDate,
            created_by: tx.context.actor.id,
            updated_by: tx.context.actor.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit(tx, row, 'payment.captured', {
          method: { after: row.method },
          amount: { after: row.amount },
          currency: { after: row.currency },
          status: { after: 'captured' },
        });
        await this.publish(tx, PaymentCaptured, row, businessDate);
        return { status: 201, headers: {}, body: paymentView(row) };
      }),
    );
  }

  /**
   * Starts an online payment: the provider creates an order and the client completes payment on the
   * provider's hosted checkout. The payment ID is derived from the Idempotency-Key (a retry returns
   * the same payment and order).
   */
  async startOnline(
    propertyId: string,
    folioId: string,
    input: { amount: string; provider: string },
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('payment:online:create', { propertyId });
    const provider = this.providers.get(input.provider);
    if (provider === undefined)
      throw new ValidationError([{ path: 'provider', message: 'not configured for this cell' }]);
    const folio = await this.openFolio(propertyId, folioId);
    const amountMinor = this.representable(input.amount, folio.currency);
    const ctx = currentContext();
    const id = uuidv5(
      NAMESPACE,
      `pay|${ctx.tenant.organizationId}|${propertyId}|${ctx.actor.id}|${request.operation}|${request.key}`,
    );
    const existing = await this.tx((tx) => this.find(tx, propertyId, id));
    if (existing !== undefined) {
      if (
        existing.request_fingerprint === null ||
        !existing.request_fingerprint.equals(request.fingerprint)
      )
        throw new IdempotencyKeyReuseError();
      return {
        status: 201,
        replayed: true,
        headers: {},
        body: this.startView(existing, provider),
      };
    }
    const payable = await this.folios.payableCharges(propertyId, folio.id);
    // Fail early, before the provider creates an order; the insert below checks again under the lock.
    await this.tx((tx) =>
      this.assertWithinOutstanding(tx, propertyId, folio.id, payable, input.amount),
    );
    const order = await provider.createOrder({
      paymentId: id,
      amountMinor,
      currency: folio.currency,
    });
    try {
      const row = await this.tx(async (tx) => {
        await this.assertWithinOutstanding(tx, propertyId, folio.id, payable, input.amount);
        const created = await tx.db
          .insertInto('app.pay_payment')
          .values({
            id,
            organization_id: tx.context.tenant.organizationId,
            property_id: propertyId,
            folio_id: folio.id,
            reservation_id: folio.reservation_id,
            method: 'online',
            provider: provider.name,
            provider_order_ref: order.orderRef,
            amount: input.amount,
            currency: folio.currency,
            status: 'pending',
            request_fingerprint: request.fingerprint,
            created_by: tx.context.actor.id,
            updated_by: tx.context.actor.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit(tx, created, 'payment.started', {
          provider: { after: provider.name },
          amount: { after: created.amount },
          status: { after: 'pending' },
        });
        return created;
      });
      const body: OnlinePaymentStart = {
        payment: paymentView(row),
        provider: provider.name,
        client: order.client,
      };
      return { status: 201, headers: {}, body };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await this.tx((tx) => this.find(tx, propertyId, id));
      if (raced === undefined) throw error;
      return {
        status: 201,
        replayed: true,
        headers: {},
        body: this.startView(raced, provider),
      };
    }
  }

  /**
   * Completes an online payment from the client's proof, verified server-side against the order HOS
   * created. Idempotent: a captured payment stays captured; a second, different proof is refused.
   */
  async completeOnline(
    propertyId: string,
    paymentId: string,
    proof: Readonly<Record<string, string>>,
  ): Promise<PaymentView> {
    requirePermission('payment:online:create', { propertyId });
    const current = await this.tx((tx) => this.load(tx, propertyId, paymentId));
    if (
      current.method !== 'online' ||
      current.provider === null ||
      current.provider_order_ref === null
    )
      throw new StateConflictError('payment.not_online');
    if (current.status !== 'pending') return paymentView(current);
    const provider = this.providers.get(current.provider);
    if (provider === undefined) throw new StateConflictError('payment.provider_not_configured');
    const verified = await provider.verifyCompletion({
      orderRef: current.provider_order_ref,
      proof,
    });
    // A proof that does not verify changes nothing: only the provider's own decline fails a payment
    // (otherwise anyone able to call this route could fail someone else's pending payment).
    if (!verified.ok && verified.code === 'signature_invalid')
      throw new StateConflictError('payment.proof_invalid');
    const calendarDate = await this.folios.propertyDate(propertyId, new Date());
    return paymentView(
      await this.tx(async (tx) => {
        const row = await this.load(tx, propertyId, paymentId, true);
        if (row.status !== 'pending') return row;
        // Only a capture is a financial posting: it passes the gate (date from the database, no freeze).
        const businessDate = verified.ok
          ? ((await postingGate(tx, propertyId)) ?? calendarDate)
          : calendarDate;
        try {
          const updated = await tx.db
            .updateTable('app.pay_payment')
            .set(
              verified.ok
                ? {
                    status: 'captured',
                    provider_payment_ref: verified.paymentRef,
                    captured_at: new Date(),
                    business_date: businessDate,
                    version: row.version + 1,
                    updated_at: new Date(),
                    updated_by: tx.context.actor.id,
                  }
                : {
                    status: 'failed',
                    failure_code: verified.code,
                    version: row.version + 1,
                    updated_at: new Date(),
                    updated_by: tx.context.actor.id,
                  },
            )
            .where('organization_id', '=', tx.context.tenant.organizationId)
            .where('id', '=', row.id)
            .where('status', '=', 'pending')
            .returningAll()
            .executeTakeFirstOrThrow();
          await this.audit(tx, updated, verified.ok ? 'payment.captured' : 'payment.failed', {
            status: { before: 'pending', after: updated.status },
            ...(verified.ok ? {} : { failure_code: { after: updated.failure_code } }),
          });
          await this.publish(
            tx,
            verified.ok ? PaymentCaptured : PaymentFailed,
            updated,
            businessDate,
          );
          return updated;
        } catch (error) {
          // The same provider payment cannot be attached to two HOS payments.
          if (isUniqueViolation(error))
            throw new StateConflictError('payment.provider_payment_reused');
          throw error;
        }
      }),
    );
  }

  /** Refunds part or all of a captured payment; the total refunded never exceeds the captured amount. */
  async refund(
    propertyId: string,
    paymentId: string,
    input: { amount: string; reason: string },
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('payment:refund', { propertyId });
    const calendarDate = await this.folios.propertyDate(propertyId, new Date());
    const result = await this.tx((tx) =>
      this.idempotency.run(tx, PAYMENT_MANIFEST, request, async () => {
        const businessDate = (await postingGate(tx, propertyId)) ?? calendarDate;
        const payment = await this.load(tx, propertyId, paymentId, true);
        if (payment.status !== 'captured')
          throw new StateConflictError(`payment.${payment.status}`);
        this.representable(input.amount, payment.currency);
        if (scaled(payment.refunded_amount) + scaled(input.amount) > scaled(payment.amount))
          throw new StateConflictError('payment.refund_exceeds_captured');
        const offline = payment.method !== 'online';
        const refund = await tx.db
          .insertInto('app.pay_refund')
          .values({
            id: uuidv7(),
            organization_id: tx.context.tenant.organizationId,
            property_id: propertyId,
            payment_id: payment.id,
            amount: input.amount,
            currency: payment.currency,
            status: offline ? 'succeeded' : 'pending',
            business_date: offline ? businessDate : null,
            reason: input.reason,
            created_by: tx.context.actor.id,
            updated_by: tx.context.actor.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        const reserved = await this.bumpRefunded(tx, payment, scaled(input.amount));
        await this.auditRefund(
          tx,
          refund,
          offline ? 'payment.refund_succeeded' : 'payment.refund_requested',
        );
        await this.audit(tx, reserved, 'payment.refund_reserved', {
          refunded_amount: { before: payment.refunded_amount, after: reserved.refunded_amount },
        });
        if (offline)
          await this.publish(tx, PaymentRefunded, reserved, businessDate, refund.id, refund.amount);
        return { status: 201, headers: {}, body: refundView(refund) };
      }),
    );
    const refund = result.body as RefundView;
    if (result.replayed === true || refund.status !== 'pending') return result;
    return { ...result, body: await this.settleOnlineRefund(propertyId, refund.id) };
  }

  /** Calls the provider for a pending online refund, then records the outcome (idempotent). */
  async settleOnlineRefund(propertyId: string, refundId: string): Promise<RefundView> {
    const { refund, payment } = await this.tx(async (tx) => {
      const r = await tx.db
        .selectFrom('app.pay_refund')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('property_id', '=', propertyId)
        .where('id', '=', refundId)
        .executeTakeFirst();
      if (r === undefined) throw new NotFoundError();
      return { refund: r, payment: await this.load(tx, propertyId, r.payment_id) };
    });
    if (refund.status !== 'pending') return refundView(refund);
    const provider = payment.provider === null ? undefined : this.providers.get(payment.provider);
    if (provider === undefined || payment.provider_payment_ref === null)
      throw new StateConflictError('payment.provider_not_configured');
    let outcome: Awaited<ReturnType<PaymentProvider['refund']>>;
    try {
      outcome = await provider.refund({
        paymentRef: payment.provider_payment_ref,
        amountMinor: this.representable(refund.amount, refund.currency),
        refundId: refund.id,
      });
    } catch (error) {
      if (error instanceof PaymentProviderError)
        outcome = { status: 'failed', refundRef: null, code: error.code };
      else throw error; // transient: the refund stays pending, retried later
    }
    if (outcome.status === 'pending') return refundView(refund);
    const calendarDate = await this.folios.propertyDate(propertyId, new Date());
    return refundView(
      await this.tx(async (tx) => {
        // A refund that succeeded is a financial posting: it passes the gate.
        const businessDate =
          outcome.status === 'succeeded'
            ? ((await postingGate(tx, propertyId)) ?? calendarDate)
            : calendarDate;
        const updated = await tx.db
          .updateTable('app.pay_refund')
          .set({
            status: outcome.status,
            business_date: outcome.status === 'succeeded' ? businessDate : null,
            provider_refund_ref: outcome.refundRef,
            failure_code: outcome.status === 'failed' ? (outcome.code ?? 'provider_failed') : null,
            version: refund.version + 1,
            updated_at: new Date(),
            updated_by: tx.context.actor.id,
          })
          .where('organization_id', '=', tx.context.tenant.organizationId)
          .where('id', '=', refund.id)
          .where('status', '=', 'pending')
          .returningAll()
          .executeTakeFirst();
        if (updated === undefined) return refund;
        const locked = await this.load(tx, propertyId, payment.id, true);
        if (updated.status === 'failed') {
          // Release the reserved amount: a failed refund gives nothing back.
          const released = await this.bumpRefunded(tx, locked, -scaled(updated.amount));
          await this.audit(tx, released, 'payment.refund_released', {
            refunded_amount: { before: locked.refunded_amount, after: released.refunded_amount },
          });
        } else {
          await this.publish(tx, PaymentRefunded, locked, businessDate, updated.id, updated.amount);
        }
        await this.auditRefund(
          tx,
          updated,
          updated.status === 'succeeded' ? 'payment.refund_succeeded' : 'payment.refund_failed',
        );
        return updated;
      }),
    );
  }

  /**
   * Payments captured and refunds that succeeded on a business date, per currency (the day close's
   * figures, exact because they come from M5's own records, not from the folio's asynchronous postings).
   * No staff permission: O1 authorizes.
   */
  async totalsForDate(
    propertyId: string,
    date: string,
    from: Date,
    to: Date,
  ): Promise<{ currency: string; captured: string; refunded: string }[]> {
    return this.tx(async (tx) => {
      const orgId = tx.context.tenant.organizationId;
      const captured = await tx.db
        .selectFrom('app.pay_payment')
        .select(['currency', 'amount'])
        .where('organization_id', '=', orgId)
        .where('property_id', '=', propertyId)
        .where('status', '=', 'captured')
        .where((eb) =>
          eb.or([
            eb('business_date', '=', date),
            // Rows from before M5 recorded the business date fall back to the day's instants.
            eb.and([
              eb('business_date', 'is', null),
              eb('captured_at', '>=', from),
              eb('captured_at', '<', to),
            ]),
          ]),
        )
        .limit(20000)
        .execute();
      const refunded = await tx.db
        .selectFrom('app.pay_refund')
        .select(['currency', 'amount'])
        .where('organization_id', '=', orgId)
        .where('property_id', '=', propertyId)
        .where('status', '=', 'succeeded')
        .where((eb) =>
          eb.or([
            eb('business_date', '=', date),
            eb.and([
              eb('business_date', 'is', null),
              eb('updated_at', '>=', from),
              eb('updated_at', '<', to),
            ]),
          ]),
        )
        .limit(20000)
        .execute();
      const sums = new Map<string, { captured: bigint; refunded: bigint }>();
      const bucket = (currency: string) => {
        const existing = sums.get(currency);
        if (existing !== undefined) return existing;
        const created = { captured: 0n, refunded: 0n };
        sums.set(currency, created);
        return created;
      };
      for (const r of captured) bucket(r.currency).captured += scaled(r.amount);
      for (const r of refunded) bucket(r.currency).refunded += scaled(r.amount);
      const text = (v: bigint) => `${v / SCALE}.${String(v % SCALE).padStart(4, '0')}`;
      return [...sums.entries()].map(([currency, v]) => ({
        currency,
        captured: text(v.captured),
        refunded: text(v.refunded),
      }));
    });
  }

  /**
   * Payments and refunds still pending (the day close lists them; they are not failures). No staff
   * permission: O1 authorizes.
   */
  async pendingItems(propertyId: string): Promise<{
    payments: { id: string; amount: string; currency: string }[];
    refunds: { id: string; amount: string; currency: string }[];
  }> {
    return this.tx(async (tx) => {
      const orgId = tx.context.tenant.organizationId;
      const payments = await tx.db
        .selectFrom('app.pay_payment')
        .select(['id', 'amount', 'currency'])
        .where('organization_id', '=', orgId)
        .where('property_id', '=', propertyId)
        .where('status', '=', 'pending')
        .orderBy('id')
        .limit(100)
        .execute();
      const refunds = await tx.db
        .selectFrom('app.pay_refund')
        .select(['id', 'amount', 'currency'])
        .where('organization_id', '=', orgId)
        .where('property_id', '=', propertyId)
        .where('status', '=', 'pending')
        .orderBy('id')
        .limit(100)
        .execute();
      return { payments, refunds };
    });
  }

  // ---------------------------------------------------------------- internals

  private async openFolio(propertyId: string, folioId: string) {
    const folio = await this.folios.facts(propertyId, folioId);
    if (folio === null) throw new NotFoundError();
    if (folio.status !== 'open') throw new StateConflictError('folio.closed');
    return folio;
  }

  /**
   * A payment may not exceed what is still owed on the folio (decision D-3: overpayments are rejected;
   * there are no deposits or guest credit). Owed = the folio's charges (F1) less what M5 has captured
   * (net of refunds) or is waiting for on online payments started in the last day. M5's own records are
   * used, not the folio's payment postings, because those arrive asynchronously. The per-folio lock makes
   * concurrent payments take turns, so two requests cannot both fit into the same remaining balance.
   * `payable` is read from F1 before this transaction (a module cannot open a second one).
   */
  private async assertWithinOutstanding(
    tx: Tx,
    propertyId: string,
    folioId: string,
    payable: string,
    amount: string,
  ): Promise<void> {
    await lockResource(tx, `folio:${folioId}`);
    const rows = await tx.db
      .selectFrom('app.pay_payment')
      .select(['amount', 'refunded_amount', 'status', 'created_at'])
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('folio_id', '=', folioId)
      .where('status', 'in', ['captured', 'pending'])
      .limit(5000)
      .execute();
    const horizon = Date.now() - PENDING_ONLINE_HOLD_MS;
    let committed = 0n;
    for (const r of rows) {
      if (r.status === 'captured') committed += scaled(r.amount) - scaled(r.refunded_amount);
      else if (r.created_at.getTime() >= horizon) committed += scaled(r.amount);
    }
    const owed = payable.startsWith('-') ? 0n : scaled(payable);
    if (scaled(amount) > owed - committed) throw new StateConflictError('payment.exceeds_balance');
  }

  private representable(amount: string, currency: string): bigint {
    try {
      const minor = toMinorUnits(amount, currency);
      if (minor <= 0n) throw new PaymentProviderError('amount_not_positive');
      return minor;
    } catch (error) {
      if (error instanceof PaymentProviderError)
        throw new ValidationError([{ path: 'amount', message: `not a valid ${currency} amount` }]);
      throw error;
    }
  }

  private async bumpRefunded(tx: Tx, payment: PaymentRow, delta: bigint): Promise<PaymentRow> {
    return tx.db
      .updateTable('app.pay_payment')
      .set({
        refunded_amount: unscaled(scaled(payment.refunded_amount) + delta),
        version: payment.version + 1,
        updated_at: new Date(),
        updated_by: tx.context.actor.id,
      })
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('id', '=', payment.id)
      .where('version', '=', payment.version)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  private startView(row: PaymentRow, provider: PaymentProvider): OnlinePaymentStart {
    return {
      payment: paymentView(row),
      provider: provider.name,
      client: row.provider_order_ref === null ? {} : { order_id: row.provider_order_ref },
    };
  }

  private audit(
    tx: Tx,
    p: PaymentRow,
    action: string,
    changes: Record<string, { before?: unknown; after?: unknown }>,
  ) {
    return appendAudit(tx, PAYMENT_MANIFEST, {
      table: 'app.pay_payment',
      action,
      entityType: 'payment',
      entityId: p.id,
      entityVersion: p.version,
      propertyId: p.property_id,
      changes,
    });
  }

  private auditRefund(tx: Tx, r: RefundRow, action: string) {
    return appendAudit(tx, PAYMENT_MANIFEST, {
      table: 'app.pay_refund',
      action,
      entityType: 'refund',
      entityId: r.id,
      entityVersion: r.version,
      propertyId: r.property_id,
      changes: {
        amount: { after: r.amount },
        status: { after: r.status },
        payment_id: { after: r.payment_id },
      },
    });
  }

  private async publish(
    tx: Tx,
    contract: typeof PaymentCaptured | typeof PaymentRefunded,
    p: PaymentRow,
    businessDate: string,
    refundId?: string,
    refundAmount?: string,
  ): Promise<void> {
    const base = {
      business_date: businessDate,
      payment_id: p.id,
      folio_id: p.folio_id,
      reservation_id: p.reservation_id,
      method: p.method,
      amount: refundAmount ?? p.amount,
      currency: p.currency,
    };
    if (refundId !== undefined)
      await publishEvent(
        tx,
        PaymentRefunded,
        { ...base, refund_id: refundId },
        { propertyId: p.property_id },
      );
    else
      await publishEvent(tx, contract as typeof PaymentCaptured, base, {
        propertyId: p.property_id,
      });
  }

  private async load(tx: Tx, propertyId: string, id: string, lock = false): Promise<PaymentRow> {
    let q = tx.db
      .selectFrom('app.pay_payment')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('id', '=', id);
    if (lock) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (row === undefined) throw new NotFoundError();
    return row;
  }

  private find(tx: Tx, propertyId: string, id: string) {
    return tx.db
      .selectFrom('app.pay_payment')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('property_id', '=', propertyId)
      .where('id', '=', id)
      .executeTakeFirst();
  }

  private tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction<PaymentTables, T>(PAYMENT_MANIFEST, work);
  }
}
