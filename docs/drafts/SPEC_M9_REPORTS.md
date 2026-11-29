# M9 Reports & Analytics: initial scope as implemented (DRAFT, not approved)

**Status: draft record of the implemented initial scope (module map §7, Tier 3 "M9 (initial)").** The approved module map is unchanged. Names, paths and shapes below are provisional until a specification is approved.

**Rule (MM-10):** M9 is never a source of truth. Its tables are read models filled from other modules' events, plus its own saved report definitions.

## Read models (events consumed, one consumer each)

| Consumer | Events | Table | Idempotency |
|---|---|---|---|
| `reports.stays` | `reservation.*` (B2) | `rpt_stay` | one row per reservation, replaced only by a higher version |
| `reports.postings` | `folio.posting.created`, `folio.posting.reversed` (F1) | `rpt_posting` | one row per posting; only room charges, charges and allowances (a reversal counts in the bucket of the posting it reverses) |
| `reports.payments` | `payment.captured`, `payment.refunded` (M5) | `rpt_payment_event` | one row per event |
| `reports.housekeeping` | `housekeeping.task.completed`, `housekeeping.inspection.completed` (O2) | `rpt_hk_event` | one row per event |
| `reports.guests` | `crm.guest.created` (B3) | `rpt_guest_event` | one row per event |

F1's two posting events gained two **optional** fields (`business_date`, `corrected_kind`), compatible with version 1.

## Reports and API (property-scoped, under `/v1/organizations/{org}/properties/{property}/`)

| Path | Needs permissions of the underlying data |
|---|---|
| `GET dashboards/property` | each section needs its own: stays `reservation:read`; occupancy `reservation:read` + `inventory:room:read`; revenue `folio:read`; payments `payment:read`; housekeeping `housekeeping:read`. Sections the caller cannot read are omitted and listed. |
| `GET reports/occupancy` (occupancy, ADR, RevPAR) | `reservation:read`, `inventory:room:read`, `folio:read` |
| `GET reports/revenue` | `folio:read` |
| `GET reports/payments` | `payment:read` |
| `GET reports/housekeeping` | `housekeeping:read` |
| `GET reports/guests` | `crm:guest:read`, `reservation:read` |
| `GET reports/kpis` | none beyond property access |
| `GET/POST report-definitions`, `POST report-definitions/{id}/archive`, `GET report-definitions/{id}/run` | create and archive need `report:definition:manage` and the report's data permissions; list and run need the report's data permissions |

All reports take `from`, `to` (at most 366 days) and `format=csv`. Every result carries the KPI definition versions used, the time it is current to, the currency, and warnings.

New permissions: `report:definition:manage` (assignable), `report:model:build` (consumer identities only, not assignable).

## KPI catalogue (versioned definitions, MM-10)

Rooms available, rooms occupied, occupancy, room revenue, ADR, RevPAR, total revenue, net payments, tasks completed (all version 1). Definitions are in `modules/reports/public/contracts.ts` and are returned by the API.

## Not implemented, and why

- **Historical backfill:** read models contain only events delivered after M9 was deployed. No customer data exists yet; before one does, a backfill or replay is needed (unresolved).
- **Room history:** rooms available uses the rooms active when the report runs, so changes to the room count are not reflected in past days. Out-of-order rooms are not deducted until O3 exists.
- **Forecast ("on the books") reports:** only actual occupancy is reported.
- **Tax:** revenue is before tax; F6 does not exist yet.
- **Reversal of a transfer-in** is not counted as a revenue change.
- **Mixed currencies:** a property with more than one currency in the period shows the largest and a warning.
- **Scheduled and background reports, the `report.generated` event, BI-tool export (Q-08, U-002):** not implemented.
- **F&B, maintenance, inventory reports:** arrive with their modules (M1, O3, M2).
- **Financial reports must agree with F5 (module map M9):** F5 does not exist yet; reconciliation is not possible.
