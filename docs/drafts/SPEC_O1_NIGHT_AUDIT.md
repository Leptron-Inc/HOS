# O1 Night Audit and Property Business Date: implementation record (draft)

**Status:** implemented and verified locally on 2026-12-02 (branch `phase1-closure`, not committed unless stated in
[CURRENT_STATE.md](../../CURRENT_STATE.md)). A record of what was built, **not an approved contract**: entity, field,
route, event and permission names are provisional until the O1 specification is approved.

**Governing decision:** TQ-04, option B, stated by the founder (migration `20261201000100`, 2026-12-01; restated in the
2026-12-02 mandate): the property business date is a separate, explicitly managed date, independent of the calendar
date. It is **not** recorded in [DECISION_LOG.md](../DECISION_LOG.md); recording it as a D-number needs authorization.

## 1. The business date

| Rule | Implementation |
|---|---|
| One authoritative open day per property | `app.fd_business_day` (one row per date; unique partial index: at most one `open`) |
| Time zone stored with the date | `time_zone` and `tzdb_version` on every day (E-43); the zone itself is the P8 setting `localization.time_zone` |
| Never derived from UTC | calendar date = the property's own zone (`Intl` in that zone); a property with no day yet trades on its calendar date until its first close |
| Never advanced silently | only the close transaction opens the next day; nothing reads the clock to move it |
| Timestamps stay separate | postings and payments keep their instants; `business_date` is a separate column |
| Closed days are final | trigger `closed_is_final` refuses any `UPDATE` of a closed day; no `DELETE` grant |
| Central service | `NightAuditService` (O1) is the business calendar B2 reads (`BusinessCalendar`); F1 asks B2 `classifyPostingDate` (`current` / `closed` / `future`); M5, M9 and O2 take the date from B2/F1 |

## 2. The audit run

`POST …/front-desk/night-audit/close` `{ business_date, mark_no_shows, overrides[] }`, `Idempotency-Key` required.

1. Permission `frontdesk:night_audit:run` (privileged: fresh MFA) plus `reservation:read`, `folio:read`.
2. **Pre-audit findings** (`GET …/night-audit`, severity `blocker` / `warning` / `info`, each with records and a resolution):

   | Code | Severity | Resolved by |
   |---|---|---|
   | `business_day_in_future` | blocker | wait for the calendar (not overridable) |
   | `arrivals_pending` | blocker | check in, or `mark_no_shows` (needs `reservation:stay:manage`); not overridable |
   | `in_house_without_room` | blocker | assign a room, or override |
   | `payment_postings_mismatch`, `refund_postings_mismatch` | blocker | staff: wait for the postings (M5 records versus folio postings of the date). **Never overridable** (2026-12-02): a day is not closed over money the folios do not show |
   | `departures_overdue`, `departures_expected`, `departing_balances_open` | warning | staff |
   | `pending_payments`, `pending_refunds` | warning | staff (not in the day's figures) |
   | `room_charges_unposted` | info | the audit |
   | `in_house_balances`, `arrivals_unassigned_tomorrow` | info | none / staff |

   Only `in_house_without_room` can be overridden (the database normally prevents it, so it is a defensive check). An override needs `frontdesk:night_audit:override` and a reason of at least 3 characters; it is recorded on the run and in the snapshot.
3. **Run** (`app.fd_night_audit_run`): `running` → `completed` | `failed`; attempt number; exceptions seen; overrides; steps; `error_code` and `error_detail` on failure. One `running` run per property (unique partial index); one `completed` run per date. A run that stops reporting progress for 120 s is marked `failed` (`frontdesk.interrupted`) and superseded by the next attempt.
4. **Steps**, each idempotent: no-shows (B2 rules; an already-processed reservation is skipped, and earlier attempts' counts are kept); missing room nights for the date (unique `source_ref` per night); a second inspection (new blockers fail the run); the figures.
5. **Freeze, look again, advance** (see section 7): the day is frozen, the findings and figures are computed under the freeze, and **one transaction** re-verifies the freeze and then writes the snapshot, closes the day, opens the next, completes the run, writes two audit records and the `frontdesk.business_day.closed` event. A failure anywhere rolls all of it back and lifts the freeze.
6. After the advance, the new night's room charges are posted. If that fails the audit stays complete, the run notes `next_night_charges: deferred`, and the worker's posting job posts them.

## 3. Snapshot and reconciliation

`app.fd_business_day_snapshot`: insert-only (no `UPDATE`/`DELETE` grant), unique per property and date, `checksum` = SHA-256 of the canonical JSON of `figures`.
Figures: operations (arrivals, departures, in house, occupied rooms, no-shows, nights posted), the reconciliation per currency (room revenue, other charges, allowances, adjustments, net revenue, payments, refunds), M5 captured and refunded amounts, outstanding balances of in-house folios, discrepancies, the findings at close, overrides.
`GET …/night-audit/days/{date}/snapshot` returns it with `checksum_valid` (figures unaltered) and `postings_unchanged` (the date's postings today equal the snapshot's; false only after an authorized posting to the closed date).

**Stated, not invented:** tax (F6 not built) and outlet/POS revenue (no integration).

## 4. Closed-date postings

A manual charge or allowance may carry `business_date`. Later than the open date: `409 folio.posting_date_in_future`. Earlier (closed): needs `folio:posting:backdate` (privileged) and a reason; audited as `folio.posting.backdated` (posted-to date, entered-on date, reason, amount). Reversals and transfers always post on the open date and leave the original untouched.

## 5. Interfaces

| Route (under `/v1/organizations/{org}/properties/{property}/front-desk`) | Permission |
|---|---|
| `GET night-audit` | `frontdesk:night_audit:read`, `reservation:read`, `folio:read` |
| `GET night-audit/days`, `GET night-audit/runs` | `frontdesk:night_audit:read` |
| `GET night-audit/days/{date}/snapshot` | `frontdesk:night_audit:read`, `folio:read` |
| `POST night-audit/close` | `frontdesk:night_audit:run` (+ override permission when overriding) |

New permissions: `frontdesk:night_audit:read`, `:run`, `:override`, `folio:posting:backdate`. Migrations `20261201000100`, `20261202000100`.

## 6. Known limits (not hidden)

- Payment postings follow captures through the worker. A close attempted before the worker has caught up is refused (`payment_postings_mismatch`) unless overridden.
- Reading a folio balance posts any room night that is due (existing F1 behaviour); the check reads the gap first, so it is still reported.
- No no-show fee or penalty (no cancellation-penalty rule exists, B2); no recurring non-room charges (no package or add-on module); no shift or cashier reconciliation (Q-10); housekeeping, POS and maintenance are not part of the checks.
- The business date is cached for 3 s per API instance for **reads and validation only**; no financial write uses it (section 7).
- Windows Node 25.8.0 was used, not the required 26.13.1.

## 7. Concurrency strategy: the posting gate and the freeze (2026-12-02)

**Problem.** The snapshot is built from several modules' tables by separate transactions, so a posting could commit between reading the figures and closing the day, leaving a snapshot that does not match the books, or a posting on a closed date.

**Mechanism** (migration `20261202000200`, kernel `posting-gate.ts`):

1. **The gate.** Every financial write calls `kernel.posting_gate(property)` inside its own transaction: it takes a *shared* transaction-scoped advisory lock keyed by organization and property (waiting at most 5 s), reads the **open business date from the database**, and raises `frontdesk.business_day_closing` (409) if the day is frozen. Gated writes: folio manual postings, reversals, transfers, room-charge posting, the consumer that posts payments and refunds to folios (F1); payment captures (offline and online completion) and refunds (M5); check-in and check-out (B2). Refused writes are safe to retry: after the date advances they land on the new date.
2. **The freeze.** The audit takes the same lock *exclusively* in a short transaction (it waits up to 10 s for in-flight gated writes to commit), creates the first day if needed, and sets `freeze_run_id` and `freeze_until` (database clock, 60 s, extended by each step) on the open day, then commits. From then on the gate refuses every write until the date advances, the run fails (the failure releases the freeze), or the freeze lapses.
3. **Look again, under the freeze.** The findings and the figures are computed after the freeze, from committed data nobody can change. A capture that committed just before the freeze but whose folio posting is still pending shows as a reconciliation mismatch, which is **not overridable**: the close fails and is retried once the worker has caught up.
4. **The advance.** One transaction takes the lock exclusively again, proves the freeze is still this run's and still live (`kernel.business_day_freeze_valid`, database clock), then writes snapshot, close, next day and run completion. A lapsed freeze is lost for good (a run cannot re-acquire it), so a posting admitted after a lapse can never be missed by a snapshot that is then committed.
5. **M5 totals by business date.** `pay_payment.business_date` and `pay_refund.business_date` are set inside the gated transaction, so the day's M5 totals do not depend on clocks. Rows from before the column fall back to instants.
6. **Late events.** A folio posting from a payment event dated before the open date is refused (`folio.posting_date_closed`, the delivery is retried and surfaced), never posted silently to a closed date. A room night that belongs to a closed date is posted only with an audit record `folio.room_charge.late`.

**Retry and idempotency** are unchanged: the run table (one `running` run per property, one `completed` per date), the idempotency key on the closing transaction, unique `source_ref` for room nights, and B2's status checks for no-shows.

**Cache safety.** The 3 s business-date cache serves reads and pre-checks only. Every gated write takes the date from the database in its own transaction; a stale cache on another API instance can therefore not authorize a posting (tested with two API instances).

**Limitations of this strategy**
- Writes are refused (409, retry) for the seconds a close takes. A write path that does not call the gate is not protected: the list in point 1 is the complete set found by inspection of the folio, payment and reservation modules; a new financial write path must call the gate (a unit test pins the number of posting sites, so adding one fails the build until it is reviewed).
- Reservation changes other than check-in and check-out (create, modify, cancel, room moves) are not gated: operational counts in the snapshot are as at the freeze, and such a change made during the freeze is simply on the next day's figures.
- A crash between the freeze and the advance leaves the day frozen for up to 60 s (until the freeze lapses), then writes resume.
- Waiting writers hold a connection for up to 5 s; a pool exhausted by writers waiting on a long audit would delay other work. The exclusive sections are short (no other connection is needed while the lock is held).
- The worker's room-charge job logs a failure for a property that is frozen at that moment; it succeeds on its next pass.
- Tested on PostgreSQL 18 (Docker) only; the advisory-lock and `clock_timestamp()` behaviour is standard PostgreSQL but is not verified on Amazon RDS.
