# F1 Folio Management: specification (initial scope)

**Status:** DRAFT for founder approval, 2026-11-29. Implemented (initial scope) at the founder's instruction to begin F1 before its Tier 3 prerequisites are resolved; the defaults below keep every unresolved decision open.
**Sources:** blueprint (Folio Management tile), module map F1 (owns folios and postings; postings append-only, corrected by reversal), §6.1 (payments and folios), D-009, Q-15, Q-28, Q-32, U-013, U-014, U-015.

## 1. Scope

| In this release | Not yet (dependency) |
|---|---|
| One folio per reservation, opened when the guest is checked in | Folios per guest or account, routing rules (Q-28) |
| Automatic room-night charges from the reservation's nightly rates | Taxes on postings (F6, U-013/U-014): every posting carries `tax_status = not_calculated` |
| Manual charges; allowances (with reason) | Payment postings (M5, Tier 3; M5 is the single record of payments, §6.1) |
| Reversal of a posting (equal and opposite, with reason), at most once | Approval of adjustments (Q-15: primitives exist; finance rules not written) |
| Transfer of a posting to another open folio in the same currency, at most once | Invoices (F2), journal entries (F5), POS and event postings (M1, M3) |
| Folio summary (charges, allowances, payments, balance) | Multi-currency (U-014): a folio uses its reservation's currency, no conversion |
| Close at zero balance | Check-out balance rule (Q-32): check-out is not blocked yet |

## 2. Rules (defaults recorded for approval)

| Rule | Default | Operational consequence |
|---|---|---|
| When a night is charged | Once the night has begun on the property calendar (P8 time zone) while the guest is in house | Staff see the charge for tonight from check-in onward |
| Posting date (decision D-1, 2026-12-01) | Every posting is dated in the property's time zone (P8), including payments and refunds (stamped by M5), never the server's UTC date | Revenue, payments and the folio agree on the day across local midnight |
| Early check-out | Nights from the check-out date on are not charged; the first night always is | Revenue for unused nights is not posted; a penalty policy (Tier 3) may change this |
| Correction | Postings are never edited or deleted (no UPDATE/DELETE privilege); reversal or transfer creates new postings; each posting is corrected at most once (database-unique) | Errors are visible in the folio history |
| Close | Only at a zero balance (conservative default for Q-32) | Until M5 exists, a folio with charges can close only after its charges are offset |
| Amounts | `numeric(38,4)`, summed exactly (no floating point) | — |

## 3. Interfaces

`GET …/properties/{p}/reservations/{id}/folio` (opens if checked in, posts due nights, returns the folio), `GET …/folios/{id}`, `POST …/folios/{id}/postings` (charge or allowance), `POST …/folios/{id}/postings/{posting}/reverse`, `POST …/folios/{id}/postings/{posting}/transfer`, `POST …/folios/{id}/close` (If-Match).
Permissions: `folio:read`, `folio:posting:manual` (charges), `folio:posting:adjust` (allowances, reversals), `folio:transfer`, `folio:close`.
Events (module map): `folio.posting.created`, `folio.posting.reversed`, `folio.transferred`, `folio.closed`. Worker job: automatic room-night posting for in-house and recently checked-out reservations.

## 4. Tests

`apps/api/test/integration/f1-folios.integration.test.ts` (6): no folio before check-in; begun nights charged exactly once under concurrent reads; manual charge and allowance validation; reversal at most once under concurrency; transfer at most once and not reversible afterwards; append-only privileges; close only at zero balance and no postings after close; cross-tenant refusal; cashier role without adjustment permission refused; worker posting idempotent and audited.

## 5. Open decisions

Q-28 (folio structure), Q-32 (check-out balance), Q-15 (adjustment approvals), U-013/U-014/U-015 (tax, currency, legal entity), early-departure and no-show charging policy, folio numbering for invoices (F2).
