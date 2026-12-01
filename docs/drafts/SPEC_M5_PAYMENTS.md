# M5 Payment Management: specification (initial scope) and Razorpay evaluation

**Status:** DRAFT for founder approval, 2026-11-29. Implemented at the founder's instruction (provider-neutral; Razorpay evaluated, not selected: U-008 open).
**Sources:** module map M5 and §6.1 (payments and folios), D-011 (gateway contract), D-022 (no raw card numbers), U-008, U-014, Q-15, Q-32.

## 1. Scope

| In this release | Not yet |
|---|---|
| Offline payments: cash, card terminal, bank transfer; captured when recorded | Pre-authorization and deposits at booking (B2 payment link, §6.1 step 4) |
| Online payments through a `PaymentProvider` (order → hosted checkout → server-side verification) | Provider webhooks through P4 (signature, deduplication by event id, out-of-order tolerance) |
| Refunds (partial, multiple) never exceeding the captured amount | Settlement reconciliation against the provider (reports or API) |
| F1 payment and refund postings from `payment.captured` / `payment.refunded`, idempotent | Saved cards / tokenization (RBI rules, D-022), multi-currency (U-014) |
| Local test provider (development and tests only; refused in production) | A configured real provider (credentials through P4 connector references) |

## 2. Rules (defaults recorded for approval)

| Rule | Default | Consequence |
|---|---|---|
| Card data | Never reaches HOS; only provider references and a verified signature (D-022) | PCI scope stays with the provider's hosted checkout |
| Payment currency | The folio's currency; amounts must be representable in its minor units | No conversion until U-014 is decided |
| Completion proof | Verified against the order HOS created; an invalid proof changes nothing (only a provider decline fails a payment) | A forged proof cannot fail someone else's payment |
| Payment limit (decision D-3, 2026-12-01) | A payment may not exceed what is owed: the folio's charges (F1) less M5's captured (net of refunds) and recent pending online payments, checked under a per-folio lock (`payment.exceeds_balance`) | Overpayments are rejected; no deposits or guest credit |
| Refund limit | Reserved in the same transaction as the refund; database check `refunded_amount <= amount`; a failed provider refund releases its reservation | Concurrent refunds cannot over-refund |
| Refund authority | `payment:refund` requires fresh MFA | Approval rules (Q-15) can be added on top |
| Idempotency | Offline and refund requests through the idempotency store; online start derives the payment ID from the Idempotency-Key | Retries never create a second payment or order |

## 3. Interfaces

`GET …/folios/{id}/payments`, `POST …/folios/{id}/payments` (offline), `POST …/folios/{id}/online-payments` (start), `POST …/payments/{id}/complete` (client proof), `POST …/payments/{id}/refunds`. Permissions: `payment:read`, `payment:offline:record`, `payment:online:create`, `payment:refund` (privileged). Events: `payment.captured`, `payment.failed`, `payment.refunded`.

## 4. Razorpay evaluation (Indian launch market)

**Verified on Razorpay's documentation (2026-11-29):** orders via `POST /v1/orders` (amount in subunits, currency; Basic auth with key id and secret, server side only); Standard Checkout returns `razorpay_payment_id`, `razorpay_order_id`, `razorpay_signature`; signature = HMAC-SHA256(`order_id|payment_id`, key secret), using the server's order id; payment states created / authorized / captured / refunded / failed; authorized payments not captured within 3 days are auto-refunded; auto-capture is the default for orders; partial and multiple refunds up to the captured amount; refund states pending / processed / failed; webhooks signed with HMAC-SHA256 of the raw body under a per-endpoint secret (`X-Razorpay-Signature`), deduplicated by `x-razorpay-event-id`, may arrive more than once and out of order, retried for 24 hours and then disabled; separate test and live keys.
**Not verified:** refund endpoint path and response statuses, idempotency-key support for orders or refunds, refund webhook event names, settlement API, PCI scope statement, RBI tokenization details.
**Fit:** the documented model matches the provider contract (order, hosted checkout, signed completion, refund) without changing the payment domain. Webhook semantics (duplicates, reordering) match the existing P4 intake and inbox design.
**Implementation:** `apps/api/src/modules/payment/razorpay-provider.ts`, tested against a local HTTP double (`test/unit/payment-providers.test.ts`). **Externally unverified**; not wired into any environment.
**Next steps (need approval):** a Razorpay test-mode account and keys stored as P4 credential references; webhook intake as a P4 connector; then an end-to-end test in test mode.

## 5. Tests

Integration (`m5-payments.integration.test.ts`, 6): cash payment captured, posted once under repeated delivery, settles and closes the folio; payments refused on a closed folio; unrepresentable amounts and other organizations refused; 5 concurrent refunds never exceed the captured amount; refunds need MFA; online order → forged proof refused without state change → verified capture → idempotent repeat → provider payment reuse refused → online refund posted; declined payment fails and posts nothing. Unit (5): minor units, Razorpay order, signature, refund mapping, test provider.

## 6. Open decisions

U-008 (launch gateway), U-014 (currencies), Q-15 (refund approval), Q-32 (check-out balance), deposit and guarantee rules at booking, no-show and cancellation penalties.
