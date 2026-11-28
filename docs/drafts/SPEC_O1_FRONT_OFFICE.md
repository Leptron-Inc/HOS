# O1 Front Desk Operations: specification (initial scope)

**Status:** DRAFT for founder approval, 2026-11-29.
**Sources:** blueprint (Front Desk Operations tile), module map O1, MM-03, MM-04, MM-12, Q-05, Q-09, Q-10, Q-11, Q-19, Q-32. O1 is **Tier 3** in the approved order (depends on B1, B2, B3, F1, M5, O2, P5).

## 1. Purpose

O1 is the staff workspace for arrivals, in-house guests and departures: **orchestration and views**. It owns no reservation, room, folio or guest data (MM-03, MM-04, MM-12).

## 2. What can be built before Tier 3, and what cannot

| Capability | Status |
|---|---|
| Arrivals, departures, in-house lists (composed reads over B2 and B3) | Buildable once B2 and B3 exist |
| Walk-in (create a B3 guest and a B2 reservation, then check in) | Buildable once B2 exists |
| Assign, move, upgrade room; early check-in, late check-out (B2 transitions) | Buildable once B2 exists |
| Check-in and check-out actions (B2 transitions) | Buildable; clean-room check waits for O2, balance check for F1 (Q-32) |
| Folio actions (MM-12, through F1) | **Blocked**: F1 is Tier 3 |
| Registration card (Q-09: separate record or P5 document) | **Blocked** on Q-09; until decided, a scanned card can be stored as a P5 document of a sensitive class |
| Shifts and cashiering (Q-10) | **Blocked** on Q-10 |
| Kiosk and hardware (Q-11), key issuance (O5) | **Blocked** |
| Regulatory submissions such as e-FRRO (Q-19) | **Blocked** |

## 3. Interfaces (composed reads; module map)

`GET /v1/organizations/{org}/properties/{property}/front-desk/arrivals?date`, `/departures?date`, `/in-house`. Each row: reservation ID, confirmation code, status, guest display name, room type, assigned room, arrival, departure. Permissions: the owning modules' (`reservation:read`, `crm:guest:read`); O1 adds none (module map).

Actions call B2's endpoints (§6 of the B2 specification).

## 4. User interface (hotel web app)

A front-desk view with three tabs (arrivals today, in-house, departures today), a walk-in form, and per-row actions (assign room, check in, check out), each calling the real API and showing its errors. No data is shown that the API did not return.

## 5. Tests required

Lists filter by property-local date; actions respect B2 preconditions; staff without `reservation:read` see nothing; cross-property and cross-tenant isolation.

## 6. Open decisions

Q-05, Q-09, Q-10, Q-11, Q-19, Q-32; dashboards' additional KPIs (none specified).
