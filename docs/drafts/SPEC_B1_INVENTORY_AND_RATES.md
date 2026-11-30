# B1 Inventory & Rate Engine: specification (initial scope)

**Status:** DRAFT for founder approval. Written 2026-11-29 because B2 (Reservations) cannot work without B1's inventory holds (module map §5.3, §6.1; approved tier 2 order B1, B3, B2).
**Sources:** blueprint (Inventory & Rate Engine tile), module map B1 and §6.1 (hold state machine, proposed there and specified here), MM-01, MM-02, MM-03, D-010, D-013, tenancy specification rev. 2.1.
**Scope rule:** only what those sources establish. Everything else is listed in §9 as an open decision.

## 1. Purpose and boundaries

B1 owns room inventory and the rates that apply to it, and is the **only** place sellable inventory is reduced (prevents overbooking). It stores no reservation content: holds carry an opaque reservation reference (MM-03).

## 2. Initial scope (this release) and deferred scope

| In this release | Deferred (reason) |
|---|---|
| Room types; rooms (physical identity); sellable count per room type and date | Derived inventory, yield rules (no rules defined in sources) |
| Inventory holds with the §6.1 state machine (place, commit, release, expire, return) | Maintenance blocks (O3, Tier 4: consumed later as an availability input) |
| Availability search by property, dates, room type | Channel push (B4, Tier 4) |
| Rate plans; nightly rates per room type and date; restrictions: min/max stay, closed to arrival (CTA), stop sell | Revenue recommendations (M4, Tier 6); taxes (F6, Tier 3); packages (Q-02) |

**Update 2026-12-01:** rates and restrictions accept an optional `weekdays` list (0 = Sunday to 6 = Saturday) to set weekday and weekend prices in one request. A room with a confirmed or in-house stay that has not ended cannot be deactivated or moved to another room type (`409 inventory.room_in_use`); the check is made at the API layer because B2 depends on B1. The hotel app has a Setup screen for all of this.

## 3. Data model (property-scoped; all tables follow tenancy rev. 2.1: `organization_id`, `property_id`, forced RLS, `version`, history where marked)

| Entity | Key fields | Rules |
|---|---|---|
| `RoomType` | `id`, `code` (unique per property), `name`, `max_occupancy` (int ≥1), `status` (active/inactive) | History kept. Inactive types are not sellable |
| `Room` | `id`, `number` (unique per property), `room_type_id`, `floor` (optional text), `status` (active/inactive) | History kept. Room numbers are physical identity (MM-02) |
| `InventoryAllocation` | `room_type_id`, `stay_date`, `total` (rooms sellable), `held` | One row per type and night. `total` defaults to active rooms of that type; `held` counts active and committed holds. Invariant: `0 ≤ held ≤ total` (CHECK) |
| `InventoryHold` | `id` (caller-derived, idempotent), `reservation_ref` (opaque UUID), `room_type_id`, `arrival`, `departure` (exclusive), `quantity`, `status` (held/committed/released/expired/returned), `expires_at` | State machine §4 |
| `RatePlan` | `id`, `code`, `name`, `currency` (from `localization.currency` at creation), `status` | History kept |
| `Rate` | `rate_plan_id`, `room_type_id`, `stay_date`, `amount` (numeric(38,4), ≥0) | Provisional money type (tenancy §11) |
| `Restriction` | `rate_plan_id` (nullable = all plans), `room_type_id`, `stay_date`, `min_stay`, `max_stay`, `closed_to_arrival`, `stop_sell` | |

## 4. Hold state machine (from §6.1, made binding here)

```
held ──commit──▶ committed ──return──▶ returned
held ──release─▶ released
held ──expiry──▶ expired
```

- Each transition is one conditional `UPDATE … WHERE id = ? AND status = 'held'` (or `committed` for return) in B1's transaction, with the allocation change in the **same** transaction.
- Place: for every night `arrival ≤ d < departure`, increments `held` by `quantity` only if `held + quantity ≤ total` (row locks in date order to avoid deadlocks). Any night short → `no_availability`, nothing changes.
- Commit after `expires_at` (database clock) → `hold_not_active` with state `expired` even if the expiry job has not run; the commit itself performs the expiry.
- Idempotency table: commit on committed → success; release on released/expired → no-op; commit on released/expired → `hold_not_active` + actual state; return on returned → no-op; place with an existing ID and same parameters → returns the hold; different parameters → `idempotency_key_reuse`.
- Release, expiry and return give the inventory back (`held -= quantity`) in the same transaction.
- Expiry job: scheduled through P3 every minute, batch-limited; publishes `inventory.hold.expired`.
- **Hold lifetime:** P8 setting `inventory.hold_ttl_seconds`, default 900, range 60–86,400 (§6.1 says "longer than the expected payment time"; payments arrive in Tier 3).

## 5. Interfaces

**Internal (B2 only, through B1's public module interface, never its tables):** `placeHold`, `commitHold`, `releaseHold`, `returnHold`, each idempotent by hold ID.

**HTTP (`/v1/organizations/{org}/properties/{property}/…`):**

| Route | Permission |
|---|---|
| `GET/POST room-types`, `PATCH room-types/{id}` | read: `inventory:room:read`; write: `inventory:room:write` |
| `GET/POST rooms`, `PATCH rooms/{id}` | same |
| `GET availability?arrival&departure[&room_type_id][&rate_plan_id]` | `inventory:availability:read` |
| `PUT inventory/{room_type_id}?from&to` (`total` override per night) | `inventory:room:write` |
| `GET/POST rate-plans`, `PUT rates` (bulk by type and dates) | `inventory:rate:write` (module map) |
| `PUT restrictions` | `inventory:restriction:write` (module map) |

Availability response per room type: nights with `available = total − held`, nightly rate per plan, restriction flags, and `bookable` (all nights available, no stop sell, arrival not CTA, length within min/max stay).

**Events:** `inventory.hold.placed/committed/released/expired/returned`, `inventory.availability.changed`, `inventory.room.created/updated`, `rate.rate.changed`, `rate.restriction.changed` (module map names).

## 6. Validation

Dates are property-local calendar dates (`localization.time_zone`); `departure > arrival`; stay ≤ 90 nights (D-013 bounded requests; value proposed); quantity 1–50; rates ≥ 0 with ≤ 4 decimals; all bodies strict.

## 7. Security and audit

All writes audited with before/after; rate changes record their source (`user`; later `revenue_recommendation`, `ai_agent`, module map). Tenant isolation by RLS on every table. No personal data in B1.

## 8. Tests required

Concurrency: N parallel holds on the last room → exactly one succeeds. Commit vs expiry race → exactly one wins. Commit after `expires_at` without the job → `hold_not_active`. Idempotency table §4. Cross-tenant: another organization's property → 404 and RLS blocks reads. Availability honours restrictions.

## 9. Open decisions (not decided here)

- Q-02 packages (rate plan in B1 or components in B2): no package support until decided.
- Overbooking allowance per room type: not in sources; `total` cannot exceed rooms unless the founder approves an overbooking rule.
- Rate inclusiveness of tax (F6, U-014): rates are stored as entered and labelled "tax treatment undefined".
- Maximum stay length and hold TTL defaults (values above are proposals).
