# Product validation findings (2026-12-01)

Scope: end-to-end validation of the existing application against the running local stack (real API,
PostgreSQL 18, worker, outbox), on fresh organizations. Node 25.8.0, Windows, development identity
provider. No code was changed during validation. Commit under test: `a35bd91`.

Method: scripted API journeys with hand-computed expected figures, direct SQL reconciliation, a second
organization and two limited-role users for isolation, and the real-browser regression
(`tools/local/browser-check.mjs`, 20/20 pass).

## Results

Every check outcome was printed by the harness as it ran. Three product defects (D-1, D-2, D-3) were
found. The other failures on first run were errors in my own test inputs or expectations (a missing
required `date`, a wrong field name, dates beyond the rate horizon, a wrong response key, an
expectation about RevPAR rounding); each was corrected and re-run, and none turned out to be a product
defect. Roughly 90 checks ran across six stages (journey, calculations, dashboard/report
consistency, validation and edge cases, permissions and isolation, data consistency).

## Resolutions (decisions of 2026-12-01, implemented 2026-12-01)

All three defects were fixed as the founder decided. Evidence is below; the original findings follow unchanged
under "Defects (original findings)".

| ID | Decision | Status |
| --- | --- | --- |
| D-1 | Fix now: property-local dates | Fixed and verified |
| D-3 | Reject overpayments | Fixed and verified |
| D-2 | Allow with controls | Fixed and verified |

### D-1 resolution: property-local posting dates

- Change: `folio.service.ts` stamps manual charges, allowances, reversals and transfers with the property's
  calendar date (looked up before the transaction opens, through the existing P8 time-zone lookup,
  `ReservationService.propertyToday`). Payment and refund postings use a `business_date` that M5 stamps on
  `payment.captured` and `payment.refunded` (a new optional field, v1-compatible). The check-out date used to
  stop room charges is the property date at the check-out instant (`propertyDateOf`). A module cannot open a
  second tenant transaction, which is why the date is computed before the transaction and carried on the event.
- Other paths checked: reservation events (property date already), housekeeping (event `business_date`),
  front desk walk-ins (property date), M9 payments (property-zone date of the occurrence) and M9 revenue
  (the posting's own `business_date`). Remaining UTC date uses, deliberately left: the guest date-of-birth
  "past date" validation (not financial) and the worker's inventory-reconciliation lower bound (yesterday,
  UTC; only a lower bound). Legacy fallbacks (the UTC date of `occurred_at`) apply only to events published
  before the field existed.
- Regression tests (`test/integration/validation-defects.integration.test.ts`): the property date flips at
  exactly 18:30:00 UTC and not at UTC midnight (18:29:59Z, 18:30:00Z, 23:59:59Z, 00:00:01Z); at 01:30 IST every
  posting kind (room charge, charge, allowance, reversal, payment) is dated the property date while the
  server's UTC date is the previous day; the dashboard, revenue report and payments report agree with the folio
  to the rupee, with nothing on the UTC date; check-out at 01:30 IST charges the nights up to the local date.
  The test fails when the UTC date is reintroduced (verified: it reports `['charge', '2026-11-30']` against
  `'2026-12-01'`). The check-out test passes with the old code as well, because an early check-out on the
  arrival day gives the same result either way; the date lookup itself is covered by the midnight-boundary test.
- Live repeat (fresh organization, run at about 02:00 IST while the server's UTC date was still the previous
  day, hand-computed expectations): all postings dated 2026-12-01; room revenue 25,000 (12,000 seed night plus
  2 x 6,500); total revenue 24,750 (+500 charge, -250 allowance, -500 reversal); the -250 allowance on the
  property day (it was missing before); payments 12,750; occupancy 3 of 6 = 50.00 %; ADR 8,333.33; RevPAR
  4,166.67; dashboard, reports and folios agree.
- Not done: development data posted before the fix keeps its old dates (no backfill).

### D-3 resolution: overpayments rejected

- Rule (backend, `payment.service.ts`): a payment (offline, or the start of an online payment) must not exceed
  what is owed: the folio's charges (F1 `payableCharges`: everything except payment and refund postings) less
  what M5 itself has captured, net of refunds, and online payments started in the last 24 hours that are still
  pending. M5's own records are used because payment postings reach the folio asynchronously. Refusal is
  `409 payment.exceeds_balance`.
- Concurrency: a per-folio, transaction-scoped advisory lock (`lockResource` in the kernel, namespaced by
  organization) serializes payments for one folio; the check runs under the lock, inside the idempotency wrapper
  (a replay with the same key returns the original result and is never re-checked or counted twice). For online
  payments the check runs before the provider order is created and again under the lock at insert.
- A closed folio cannot go negative: a payment that would exceed the balance is refused even in the window before
  the folio shows earlier payments, so a folio cannot close at zero while a payment is in flight, and payments
  to a closed folio are refused (`folio.closed`).
- Tests: a payment above the amount owed is refused, the exact balance is accepted, and nothing more fits before
  the folio shows the payment; 5 concurrent payments of 2,000 against 5,000 owed capture exactly two (database
  total 4,000); a retry with the same key creates one payment; a refund frees exactly the refunded amount; a
  pending online payment counts; a paid and closed folio refuses further payments and stays at 0.00. Existing
  tests that relied on overpayment were corrected (the M9 fixture now pays the 3,000 owed; the M5 online test adds
  the charge it pays).
- Limits (no deposits or credit were introduced, as decided): a guest cannot prepay nights that have not been
  charged yet (charges post as each night begins); a pending online payment older than 24 hours no longer
  reserves its amount; a charge reversed after a payment can leave an open folio with a credit, which is cleared
  by a refund (a closed folio cannot go negative).

### D-2 resolution: past-dated reservations allowed with controls

- Rule (`reservation.service.ts`): an arrival before the property's date needs the new permission
  `reservation:create_backdated` (checked after the idempotent replay path) and a reason of 3 to 200 characters
  (`backdated_reason`). A reason on a current or future arrival is refused. Editing cannot move an arrival into
  the past (`409 reservation.arrival_in_past`). The administrator role covers the new permission automatically
  (permissions added later); other roles need it granted.
- Audit: action `reservation.backdated_created`, with the operator and the timestamp from the audit record, and
  the arrival, departure, reason and the property date at creation in its payload. A replay with the same
  Idempotency-Key does not add a second record.
- Seed: `tools/local/seed-hotel.mjs` sends a reason for its in-house stay; there is no bypass in the API (the seed
  runs as the organization administrator and its back-dated stay is audited like any other).
- UI: the New reservation screen asks for a reason when the arrival is before the property date, disables Book
  until one is entered, and sends it.
- Tests: refused without a reason; created with a reason by an authorized user; audit record content; reason on
  a current arrival refused; a desk clerk with `reservation:create` but not the new permission can book a current
  stay and is refused (403) a past one with or without a reason, and nothing is audited; edit into the past
  refused. Web: the reason field is shown only for a past arrival and is sent with the booking.

### Verification of the fixes (2026-12-01; Windows, Node 25.8.0, PostgreSQL 18.7 in Docker)

| Check | Result |
| --- | --- |
| API unit | 103/103 |
| API integration (24 files, throwaway PostgreSQL) | 237/237 (223 before; 14 new in `validation-defects`; corrected tests listed above) |
| Web | 22/22 (2 new); Control Plane web 2/2 |
| Real-browser regression (`tools/local/browser-check.mjs`) | 20/20 |
| Repeated financial validation, fresh organization, hand-computed values | 14/14 |
| D-2 on the live API | 6 of 7 on the first run; the 7th was my wrong expectation (it counted the seed's own audited back-dated stay), corrected |
| Tenant isolation and role permissions (fresh organizations) | 21 of 22; the one result is observation O-3 (a desk clerk with `folio:read` can run the revenue report, by design) |
| Typecheck, lint, format, API and web builds | Pass |
| Module boundaries (307 modules; run with the Node-version gate bypassed, rules unchanged) | No violations |
| Migration lint | 27 pass (no new migration) |

Not re-run: the Control Plane's own integration tests (no Control Plane code changed), Linux, Node 26.

## Defects (original findings)

**D-1 (high, FIXED, see Resolutions): manual and payment folio postings are dated with the server's UTC date, not the
property's business date.** `apps/api/src/modules/folio/folio.service.ts` lines 390 and 493
(`new Date().toISOString().slice(0, 10)`); line 125 does the same for the check-out date. Automatic room
charges use the property date correctly. For an Asia/Kolkata property, anything posted between 00:00 and
05:30 local time is dated the previous day. Observed: a 250 allowance posted at 01:16 IST on 2026-12-01
was dated 2026-11-30, so the dashboard and revenue report for 12-01 showed total revenue 18,500.00
where the folios give 18,250.00; payments are reported by property-local time, so postings and
payments disagree on the day. Fix: use `ReservationService.propertyToday(propertyId)` for these three
places, with a regression test around local midnight.

**D-2 (medium, FIXED with controls, see Resolutions): a reservation can be created with an arrival date in the past** (arrival
5 days ago returned `201`, confirmed) with no permission or reason. The local seed relies on this
(an in-house stay arriving yesterday), so it may be intended back-entry; it is a data-quality risk at
the front desk. Needs an owner decision (reject, or require a reason or a stronger permission).

**D-3 (medium-high, FIXED, see Resolutions): payment amount is not checked against the folio balance, and a payment can be
captured while the folio is being closed.** A 100 cash payment on a zero-balance folio returned
`201 captured`; the folio was then closed, and the folio ended closed at balance -100.00 (the
payment posting arrives asynchronously and landed after the close). Needs a rule: reject over-payment
or record it as a deposit/credit, and refuse a payment on a folio that is closing or closed at capture
time, not only at posting time.

## Observations (not defects, or by design)

- O-1: a booking that cannot get inventory is stored as `failed / no_availability` and answered with
  `201 Created`. Inventory is correct (the 5th DLX booking for 4 rooms did not hold a room); the status code
  is misleading for API clients.
- O-2: error codes `reservation.rate_missing` and `frontdesk.walk_in_failed` are shown raw in the UI
  (for example "frontdesk.walk_in_failed (409)"). `walk_in_failed` hides the actual reason (no room of
  that type free).
- O-3: a desk clerk holding only `folio:read` can run the revenue report. This follows MM-10 (reports
  follow the permissions of the underlying data). Whether clerks should see revenue is a policy choice.
- O-4: payments reach the folio and reports asynchronously (the balance can lag the capture by moments).
  The UI should not present a stale balance as final right after a payment.
- O-5: RevPAR/ADR are stored to 4 decimals; the UI shows 2.

## Verified working

- Journey: availability with prices; booking (13,000 for 2 nights); room assignment; front-desk check-in;
  automatic room charge (6,500); manual charge, allowance (reason required), reversal, cash and card
  payments; check-out refused with a balance (`frontdesk.balance_due`) and allowed with a recorded
  exception; check-out creates a dirty room and a checkout task; start, complete, inspect makes it inspected.
- Calculations: folio balances exact at every step; occupancy 33.33 % (2 of 6); ADR 9,250; RevPAR
  3,083.3333; payments captured 6,250 net 6,250; reports for payments and occupancy agree with the dashboard.
- Validation: end before start, adults 0 or above the room maximum, unknown IDs, extra or mistyped fields,
  zero/negative/text/5-decimal/exponent/empty amounts, allowance without reason, missing or stale
  `If-Match`, wrong-type and double room assignment, future-arrival check-in, cancelled or checked-out
  stays, double cancel, double reversal, closed folio, idempotency replay and key reuse.
- Overbooking: a 5th booking for a 4-room type does not hold a room. Early check-out releases the stay's
  room-nights.
- Isolation: no token or a tampered token gives 401; organization B cannot read or write organization A
  data by any path combination (404); the database fails closed without tenant context
  (`tenant context missing`), and no `hos_*` role is a superuser or has BYPASSRLS.
- Roles: housekeeper limited to housekeeping (dashboard shows only that section); desk clerk can read but
  not post, pay, reverse or close; neither can manage roles; invitation tokens are single use.
- Consistency: every folio's API balance equals the sum of its postings (4 folios); report posting dates
  equal folio posting dates; every payment has a report event; outbox and dead letters empty.

## Not validated

Linux run, Node 26, real identity provider/MFA, refunds, online payments (gateways are stubs), property-scoped
roles across several properties, load and concurrency beyond the simple cases above, and a manual visual
walk through every screen at all sizes.
