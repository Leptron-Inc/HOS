# B3 CRM & Guest Profile: specification (initial scope)

**Status:** DRAFT for founder approval, 2026-11-29.
**Sources:** blueprint (CRM & Guest Profile tile), module map B3, Q-04, Q-06 (answered), Q-07, Q-08, §1.1 (personal data and audit), tenancy specification rev. 2.1 (classification, erasure, tombstones), closure item B (access-request exporters).

## 1. Purpose and boundaries

B3 owns guest profiles, preferences and consent records. It does not own stay history (read copy from B2), communications (B5), loyalty (M6) or corporate credit (F3).

## 2. Scope

| In this release | Deferred (reason) |
|---|---|
| Guest profile create, read, update, deactivate; search | Merging duplicates (Q-07: contract must be defined first) |
| Preferences, including channel and language preferences | Requests (Q-04: owner undecided) |
| Consent records per purpose and channel (Q-06 answered: B3 authoritative) | 360° view parts from B5, M6, reviews (modules not built) |
| Stay-history read copy from `reservation.*` events | Corporate profiles (needs F3 relationship and corporate-rate design; listed for a later release) |
| Access-request export and erasure participation (P7) | External CRM sync (Q-08) |

## 3. Data model (organization-scoped: a guest can stay at any property of the organization; tenancy rev. 2.1)

| Entity | Fields | Classification |
|---|---|---|
| `GuestProfile` | `id`, `given_name`, `family_name`, `email` (optional), `phone` (optional, E.164), `nationality` (ISO 3166-1 alpha-2, optional), `date_of_birth` (optional), `language` (BCP 47, optional), `notes` (≤2,000), `status` (active/inactive), `version` | Personal data. History kept; erasable columns: names, email, phone, nationality, date of birth, notes |
| `GuestPreference` | `guest_id`, `category` (`channel`, `language`, `room`, `other`), `value` (≤200), `source` | Personal data |
| `ConsentRecord` | `id`, `guest_id`, `purpose` (`service_messages`, `marketing`), `channel` (`email`, `sms`, `whatsapp`, `push`, `voice`), `status` (granted/withdrawn), `source` (`staff`, `guest`, `import`), `recorded_at`, `jurisdiction_basis` (text, from P8 when defined) | Append-only: a change is a new record; the latest per purpose and channel is current |
| `GuestStay` (read copy) | `guest_id`, `reservation_id`, `property_id`, `arrival`, `departure`, `status` | Rebuilt from events (idempotent by event ID) |

Identity documents (passport scans) are **P5 documents** with a sensitive class, not B3 fields (map P5).

## 4. Interfaces

| Route (`/v1/organizations/{org}/…`) | Permission | Notes |
|---|---|---|
| `GET guests?query&cursor` | `crm:guest:read` | Prefix search on name, exact on email/phone; cursor pagination |
| `POST guests` (Idempotency-Key) | `crm:guest:write` | |
| `GET guests/{id}`, `PATCH guests/{id}` (If-Match) | read / write | |
| `GET/PUT guests/{id}/preferences` | read / write | |
| `GET/POST guests/{id}/consents` | read / `crm:consent:write` | POST appends |
| `GET guests/{id}/stays` | `crm:guest:read` | Read copy |

Internal interface: `getGuest(id)` (existence and display name for B2), `currentConsent(guest, purpose, channel)` for B5.

**Events:** `crm.guest.created/updated`, `crm.consent.changed` (module map). **Consumes:** `reservation.created/confirmed/cancelled/checked_in/checked_out/no_show` for stay history.

## 5. Personal-data rules

- Reads of guest personal data are audited **where a jurisdiction requires it** (module map; the rule comes from P8 per jurisdiction, U-013). Until a jurisdiction rule exists, the setting `crm.audit_guest_reads` (default **true**, conservative) controls it.
- Access requests: B3 registers an exporter (closure item B) returning the profile, preferences, consents and stays; no other guest's data.
- Erasure: B3 participates in data-subject erasure; erasable columns become NULL and history rows are tombstoned via the E-36 function. Erasure versus financial retention (D-012) is decided per jurisdiction; B3 holds no financial records.
- No guest data in logs, events carry IDs only.

## 6. Validation

Strict bodies; names 1–100 chars; email RFC 5322 basic form, ≤254; phone E.164; at least one of email or phone **not required** (walk-ins); date of birth not in the future.

## 7. Tests required

Cross-tenant 404 and RLS; consent append-only and current-value logic; audited reads when the setting is on; export contains only that guest; erasure tombstones history; stay copy idempotent under duplicate events.

## 8. Open decisions

Q-04 requests ownership; Q-07 merge contract; Q-08 external CRM; which jurisdictions require audited reads (U-013); retention period for inactive profiles (U-013, U-020); corporate profile design.
