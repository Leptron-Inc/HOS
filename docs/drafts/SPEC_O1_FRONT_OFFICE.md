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

## 7. Implemented scope (2026-11-30) and the defaults used for open decisions

F1, M5 and O2 now exist, so the capabilities marked blocked on them in §2 are implemented. The decisions that are still open were given **safe defaults, not permanent policy**; each is enforced by the API and recorded when overridden.

| Open item | Default implemented | Why it is safe |
|---|---|---|
| Q-09 registration card | O1 records only what the desk verified (`id_document_type`, `id_verified`, who and when). No identity numbers or images. Never blocks check-in; the desk sees "registration" as needing attention. | Holds no personal data, so no erasure duty; copies, if wanted, go to P5 later. |
| Q-10 shifts and cashiering | None. Every action is attributed to the signed-in user in the audit chain. | Adds no cash-handling concept the blueprint does not define. |
| Q-32 check-out with a balance | Check-out is refused while the folio balance is not zero. A caller holding `folio:close` may override with a reason; nothing is waived, the folio stays open, and the override (amount, reason, who) is recorded. | No receivable or write-off exists (F3 not built); the debt stays visible on the folio. |
| Room readiness for check-in (B2 rule unresolved, SPEC_B2 §9) | A room housekeeping reports dirty is refused unless the caller confirms with a reason; recorded. | The guest is never silently put in a dirty room. |

Implemented (all property-scoped, under `/v1/organizations/{org}/properties/{property}/front-desk/`):
- `arrivals`, `departures`, `in-house` (module map paths): reservations joined with guest name, room type, room, the room's housekeeping state, registration state and (in house, departed) folio balance, with flags for what needs attention. Each fact is shown only if the caller may read the owning module's data; otherwise it is `null`.
- `stays/{id}` (stay card with registration, room moves, overrides), `PUT stays/{id}/registration`, `POST stays/{id}/check-in`, `check-out`, `room-move`, `POST walk-ins`, `GET exceptions`.
- Walk-in: guest (new or existing), reservation for tonight, room (chosen, or the first free room housekeeping does not report dirty) and optional check-in, each through its owning module. The steps are separate commitments; a failure leaves earlier steps in place (the booking shows in arrivals) and repeating the request with the same Idempotency-Key resumes.
- Room move: same room type only; the vacated room becomes dirty for housekeeping when the guest was in house.
- O1 adds no permissions (module map); it needs those of B2, B3, F1, O2 and `folio:close` for the balance override.
- Events: `frontdesk.registration.completed`, `frontdesk.room.moved`, `frontdesk.exception.recorded`.
- Three small internal accessors were added to existing modules, in the style of B2's internal interfaces: `HousekeepingService.roomStatuses` and `markVacated` (O2), `FolioService.balanceFor` (F1).

**Not implemented, and why:**
- **Extend or shorten a stay, change room type (upgrade):** B2 forbids both for a stay in house (`reservation.in_house_stay_change`); an upgrade needs a rate decision B2 has not made.
- **Early check-in / late check-out as fees or time rules:** no policy exists; check-in is allowed on the arrival date and check-out on any day of the stay.
- **Kiosk (Q-11), key issuance (O5), regulatory submissions (Q-19):** blocked as in §2.
- **Folio actions inside O1:** the folio and payment screens (F1, M5) are reached from the reservation, not duplicated.
