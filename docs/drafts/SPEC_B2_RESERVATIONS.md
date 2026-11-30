# B2 Reservations Engine: specification (initial scope)

**Status:** DRAFT for founder approval, 2026-11-29.
**Sources:** blueprint (Reservations Engine tile), module map B2, §6.1 (transactions and recovery, binding pattern), MM-03, MM-04, Q-01 to Q-04, tier 2 note "B2 without booking flows that need a payment", tenancy rev. 2.1 (idempotency, versions, status lists).

## 1. Purpose and boundaries

B2 owns the reservation lifecycle and runs the reservation process as recoverable local steps with compensation (§6.1). It references guests (B3) by ID, reduces inventory only through B1 holds, and owns the assigned room (MM-04) and stay status (MM-03).

## 2. Scope

| In this release | Deferred (reason) |
|---|---|
| Create, modify (dates, room type, guest, notes), cancel | Deposits, guarantees, prepayment (M5, Tier 3; tier note) |
| One room per reservation (`ReservationRoom` with quantity 1) | Multi-room reservations vs groups (Q-01); group blocks |
| Sources: `walk_in`, `phone`, `email`, `direct` (staff-entered) | OTA/GDS import (B4, Tier 4); online booking engine (needs M5) |
| Past-dated arrival (decision D-2, 2026-12-01): needs `reservation:create_backdated` and a reason, audited; editing cannot move an arrival into the past | |
| Confirm only after B1 commit (§6.1 invariant) | Packages (Q-02), add-ons (Q-03), special requests (Q-04) |
| Room assignment, check-in, check-out, no-show (transitions started by O1 or the API) | Cancellation penalties and charges (F1, M5; policy terms in §5 recorded but not charged) |
| Recovery job and reconciliation job (§6.1) | Corporate bookings (needs B3 corporate profiles) |

## 3. Data model (property-scoped, tenancy rev. 2.1)

| Entity | Fields |
|---|---|
| `Reservation` | `id`, `confirmation_code` (8 chars, unique per property, no ambiguous characters), `guest_id`, `status`, `source`, `arrival`, `departure`, `adults`, `children`, `rate_plan_id`, `room_type_id`, `assigned_room_id` (nullable), `nightly_rates` (snapshot: date → amount, currency), `policy_snapshot` (§5), `notes` (≤2,000), `process_step`, `hold_attempt`, `version`, history kept |
| Status list | `pending`, `confirmed`, `in_house`, `checked_out`, `cancelled`, `no_show`, `failed`, `requires_review` (MM-03 and §6.1) |

`requires_review` is reachable only through the payment refund path, which does not exist until Tier 3; it is in the status list now so the list does not change later.

## 4. Process (from §6.1; payment step absent in this release)

1. Request with `Idempotency-Key` (stored with request fingerprint; replay returns the stored response; tenancy rev. 2.1).
2. B2 transaction: insert `pending` with `process_step = 'hold'`, `hold_attempt = 1`.
3. B1 `placeHold(id = uuidv5(reservation_id, attempt), …)`. No availability → reservation `failed` (reason `no_availability`), done.
4. B1 `commitHold`.
5. Only after `committed`: B2 transaction sets `confirmed`, publishes `reservation.confirmed`.
6. `hold_not_active` at step 4 → one retry with attempt 2 (place and commit); otherwise `failed` and release.

**Recovery job** (P3 scheduled, every minute): resumes `pending` reservations from `process_step`; a committed hold on a pending reservation is confirmed. **Reconciliation job** (every 15 minutes): confirmed, in-house reservations vs B1 committed holds; any mismatch publishes an alert metric and a `reservation.reconciliation.mismatch` record visible to staff; never silently corrected.

**Modify:** dates or room type change = place and commit a new hold for the new stay, then return the old hold; if the new hold fails, the reservation is unchanged (`no_availability`). **Cancel:** confirmed → return hold → `cancelled`. Pending → release hold → `cancelled`.

## 5. Policy snapshot

The reservation stores the rate plan's cancellation and guarantee terms **as text and structured fields as configured on the rate plan at booking time**. This release records them only; enforcing penalties needs F1/M5 (Tier 3) and the policy rules, which are not defined in the sources (open decision §9).

## 6. Stay transitions (MM-03; started by O1 or API)

| Transition | Preconditions |
|---|---|
| Assign room | Confirmed or in-house; room active, of the reserved type (upgrade to another type = modify), not assigned to an overlapping in-house or confirmed reservation |
| Check in | Confirmed; arrival date = property today (time zone from P8) or earlier for late arrivals; a room assigned. Room cleanliness check waits for O2 (Tier 3) |
| Check out | In-house. Folio balance check waits for F1 (Q-32) |
| No-show | Confirmed, arrival date passed. Hold returned (inventory released) |

Each transition: If-Match version, audit, event (`reservation.checked_in`, …).

## 7. Interfaces

`/v1/organizations/{org}/properties/{property}/reservations` (`GET` list with filters: arrival/departure date, status, guest; `POST` create), `/{id}` (`GET`, `PATCH` modify), `/{id}/cancel`, `/{id}/room-assignment`, `/{id}/check-in`, `/{id}/check-out`, `/{id}/no-show`.

Permissions (module map): `reservation:read`, `reservation:create`, `reservation:modify`, `reservation:cancel`; stay transitions `reservation:stay:manage`; `reservation:override_policy` reserved for policy enforcement (Tier 3).

Events (module map): `reservation.created/modified/cancelled/confirmed/checked_in/checked_out/no_show/room_assigned`; also `reservation.failed`. Consumes `inventory.hold.expired` (moves pending to recovery).

## 8. Tests required

The §6.1 invariant under concurrency (no confirmed reservation without a committed hold); last-room race; idempotent create replay; crash recovery (pending with committed hold → confirmed); modify keeps the old stay on failure; cancel returns inventory; assignment overlap refused; cross-tenant 404; every transition audited.

## 9. Open decisions

Q-01, Q-02, Q-03, Q-04; cancellation and no-show penalty rules; guarantee types; whether check-in requires a clean room (O2) or a zero folio at check-out (Q-32); confirmation code format and delivery (B5, Tier 3); maximum occupancy rules for children.
