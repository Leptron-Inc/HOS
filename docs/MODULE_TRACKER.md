# HOS module completion tracker

Audit date: 2026-12-01. Commit audited: `a35bd91` (branch `phase1-closure`). Source of the 46 IDs:
[docs/architecture/HOS_MODULE_MAP.md](architecture/HOS_MODULE_MAP.md) §2 (8 + 9 + 5 + 6 + 9 + 8 + 1 = 46).
The previously recorded baseline was treated as a starting reference only; every module below was
checked against the repository. This audit changed no code and started no module.

## Status rules (applied the same way to every module)

| Status | Rule used |
|---|---|
| Completed | Every capability in the module's approved scope exists, has automated tests, was exercised against the running stack, and no open defect is recorded against it. Deferrals that belong to later tiers or other modules are listed under Missing but do not by themselves prevent Completed. |
| In Progress | Working, tested code that delivers most of the approved scope, with named in-scope gaps or open defects. |
| Partial | Only the foundation of the module exists. |
| Not Started | No meaningful code, schema or UI exists, and nothing in the map or decisions blocks starting it. |
| Blocked | Cannot proceed because a named open decision, unapproved contract or external approval is a prerequisite, or a hard dependency is itself blocked. |

A screen existing does not make a module Completed. A missing screen counts as a missing capability.

## Summary

| Status | Count | Modules |
|---|---|---|
| Completed | 1 | P1 |
| In Progress | 16 | P2, P3, P4, P5, P6, P7, P8, C2, B1, B2, B3, O1, O2, M5, M9, F1 |
| Partial | 1 | C1 |
| Not Started | 7 | C5, C7, C8, O3, O4, M2, F7 |
| Blocked | 21 | C3, C4, C6, C9, B4, B5, O5, O6, M1, M3, M4, M6, M7, M8, F2, F3, F4, F5, F6, F8, A1 |
| **Total** | **46** | |

Overall completion (Completed / 46): **1 / 46 = 2.2 %**.
For information only, modules with any working implementation (Completed + In Progress + Partial):
18 / 46 = 39.1 %. That figure is not a completion measure.

Open defects: none known. The three defects from the 2026-12-01 validation
([VALIDATION_FINDINGS_2026-12-01.md](VALIDATION_FINDINGS_2026-12-01.md)) were fixed and verified the same day
(D-1 property-local dates in F1, M5 and the check-out date; D-3 overpayments rejected in M5; D-2 past-dated
reservations allowed with a reason and a new permission in B2). No status changed: each module still has
in-scope gaps, so none becomes Completed because of these fixes.

Test inventory after the defect fixes: API unit 103; API integration 237/237 in 24 files (per-module counts below
are from the audit and are lower by the tests added since: B2 and F1 and M5 and M9 unchanged in number, plus the 14
cross-module regression tests in `validation-defects`); web 22, Control Plane web 2, Control Plane 5 integration +
operator-token unit tests; real-browser journey `tools/local/browser-check.mjs` 20 checks (passes).
"Validated live" below means exercised against the running API, database and worker on 2026-12-01.

---

## 1. Platform Foundation

### P1 Multi-Tenant Architecture: COMPLETED
- Implemented: organizations, properties (provisioning only, D-020), departments with history, tenant context, forced row-level security on every tenant table, tenant transactions, idempotency store, version history.
- Missing: none in approved scope. No UI by design (provisioned through the Control Plane).
- Dependencies: none.
- Evidence: `apps/api/src/modules/tenancy` (748 lines), `apps/api/src/kernel`; migrations `20261127000100` to `000600`; 8 routes (`tenancy.controller.ts`); tests `p1-tenancy-kernel` (25), `http-p1-p2` (21, shared with P2), `catalog` (14, schema and RLS catalogue). Validated live: organization B could not read or write organization A by any path (404); the database refuses queries without tenant context (`tenant context missing`); no `hos_*` role is superuser or has BYPASSRLS.
- Next action: none beyond keeping isolation tests in every new module.

### P2 Identity & Access Management: IN PROGRESS
- Implemented: JWKS credential verifier (provider-neutral claims), principals per realm, roles from a permission registry, assignments at organization/property/department scope, grant cache with cross-instance invalidation, invitations (single-use), session revocation, service identities, MFA policy for privileged operations, denial recording.
- Missing: real identity-provider sign-in and SSO (D-021 open; MFA is enforced but inert until a provider issues `amr`/`auth_time`); no user, role or assignment screens in the hotel app (API only).
- Dependencies: P1, P3, P7; identity-provider decision (D-021).
- Evidence: `modules/iam` (2,104 lines), 13 routes, migration `20261127001000`; tests `http-p1-p2`, `mfa-enforcement` (9), `multi-instance-invalidation` (5), unit `credential-verifier-claims`, `mfa-policy`. Validated live: invite, accept, role, assignment created housekeeper and desk-clerk users whose permissions held; privilege escalation attempts refused; invitation token not reusable.
- Next action: identity-provider decision (founder); then provider sign-in; then a user and role administration screen.

### P3 Event & Workflow Engine: IN PROGRESS
- Implemented: transactional outbox, relay, inbox deduplication, local queue adapter, consumers with retries and dead letters (audited replay), versioned event contracts, workflow definitions and instances, approvals, scheduled tasks, event triggers.
- Missing: business rule engine (a blueprint responsibility; no condition or rule evaluation exists); no UI; SQS FIFO adapter tested against a local double only (no AWS resources, D-025).
- Dependencies: P1, P7.
- Evidence: `modules/workflow` (1,393 lines), `platform/worker/*`, 11 routes, migrations `20261127001200`, `001300`; tests `p3-eventing-workflow` (12), `sqs-outbox` (2), unit `aws-sqs-queue`. Validated live: after a day of mixed operations, outbox and dead letters were empty and every report read model matched its source tables.
- Next action: specify and build the rule layer; real SQS validation needs D-025 approval.

### P4 Integration Hub: IN PROGRESS
- Implemented (Tier 1 framework): versioned connector catalogue (signed webhook, HTTP endpoint), lifecycle with separate activation permission, credential references with local encrypted store, health checks, outbound retries, circuit breaker and rate limit, webhook intake with signature check and deduplication, integration logs, organization- and property-level instances.
- Missing: data mapping and transformation; sync and reconciliation jobs; any provider connector (payment-provider webhook intake not built); no UI; Secrets Manager adapter tested against a double only.
- Dependencies: P2, P3, P7, P8.
- Evidence: `modules/integration` (1,425 lines), 6 routes + `webhook.controller.ts`, migration `20261127001600`; tests `p4-integration-hub` (9), unit `authorization-and-connectors`, `aws-secret-store`.
- Next action: build mapping and reconciliation when the first real connector (payments, channel, messaging) is approved.

### P5 Document Management: IN PROGRESS
- Implemented: documents per class and scope, append-only versions, encrypted local storage adapter, streamed downloads, audited sensitive reads, metadata search, retention from P8, deletion lifecycle with tombstones.
- Missing: templates and digital signatures (Q-17 provider undecided); separate KMS key per class and presigned URLs (design proposed, not approved); no UI; S3/KMS adapter tested against a double only.
- Dependencies: P1, P7, P8.
- Evidence: `modules/documents` (878 lines), 6 routes, migration `20261127001700`; tests `p5-documents` (6), unit `aws-s3-document-storage`.
- Next action: Q-17 decision; document screens when O1 registration copies or invoices need them.

### P6 Observability & Monitoring: IN PROGRESS
- Implemented: redacting structured logger, request and correlation IDs, W3C trace context, metrics registry, operations port, error fingerprints, job gauges, liveness and readiness, log and trace export counters.
- Missing: alert rules and incident records (depend on CloudWatch, D-025); export of aggregated health to C5.
- Dependencies: P1.
- Evidence: `platform/ops/ops-server.ts`, `kernel/observability`, health controller; tests `health.*`, `observability-export`, `app.integration` (4). Health endpoints validated live (`/health/ready` 200).
- Next action: alerting design once AWS spend is approved; feed for C5.

### P7 Security & Compliance: IN PROGRESS
- Implemented: hash-chained audit writer with chain verification, tenant audit API, system security log (aggregation, full-fidelity mode, operations interface), data-subject erasure and access-request export, integrity monitor, security headers, rate limiting, strict validation.
- Missing: backup and disaster-recovery drills; vulnerability management; E-46 items 1 to 3 (break-glass, protected database logs, CloudTrail), all needing AWS; independent security review not done.
- Dependencies: P1, P2, P3.
- Evidence: `modules/security` (770 lines), 7 + 5 routes, migrations `20261127001100`, `001500`, `20261128000300`, `000400`; tests `p7-security-compliance` (4), `security-log-ops` (10), `data-request-export` (10).
- Next action: approve E-46 drafts and AWS validation plan; commission the security review.

### P8 Configuration & Settings: IN PROGRESS
- Implemented: setting registry with schemas and override levels, template snapshots at provisioning, organization and effective-dated property overrides, inheritance with template locks, versions and history, cache invalidation. Effective configuration is shown in the hotel app (read-only) and edited per property in the Control Plane.
- Missing: feature flags (no flag code exists); localization resources and language packs; theme and branding (only a `branding.display_name` setting); regional template publication (D-012, U-012 to U-020).
- Dependencies: P1, P2, P3.
- Evidence: `modules/configuration` (889 lines), 7 routes, migration `20261127001400`; test `p8-configuration` (9). Time-zone and currency settings drove correct property dates and prices in live validation (but see D-1).
- Next action: feature-flag design (MM-15) with C7; regional templates need founder input.

---

## 2. Leptron Control Plane (separate application and database)

### C1 Customer Management: PARTIAL
- Implemented: create customer organization with first administrator, provisioning trigger and retry, one-time invitation, organization list and detail, UI (redesigned shell).
- Missing: customer contacts; contract metadata and status tracking; update and deactivate organization.
- Dependencies: Control Plane identity and audit (implemented); Q-20 audit contract (draft, unapproved).
- Evidence: `apps/control-plane/src` (15 routes), migration `0001_control_plane_registry.sql` (tables `operator_grant`, `customer_organization`, `property_registration`, `provisioning_request`, `audit_record`, `audit_head`; no contact or contract table); tests `control-plane.integration` (5), web test (2). Validated live: organizations created and provisioned through the console.
- Next action: add contacts and contract metadata after Q-20 approval.

### C2 Property Management (Control Plane): IN PROGRESS
- Implemented: add property to an organization, idempotent provisioning through the cell API, retry, activate and deactivate, per-property configuration with applied-version tracking, provisioning request log, UI.
- Missing: template proposal, review and validation steps of the D-012 workflow (no published regional templates); eligible-integration listing; read-only routing directory API.
- Dependencies: C1, cell provisioning API (P1, P8).
- Evidence: `registry.service.ts`, `cell-client.ts`; routes `organizations/:id/properties`, `properties/:id/provision|status|configuration`; test above. Validated live (Demo Seaside Resort provisioned end to end).
- Next action: needs the CX-16 contract and regional template decisions.

### C3 Subscription & Licensing: BLOCKED
- Implemented: none. Missing: plans, subscriptions, entitlements, entitlement feed to cells.
- Dependencies: C1, C2; entitlement model U-022 (open).
- Evidence: no code or schema (no routes beyond the 15 listed; no `plan`/`subscription` table).
- Next action: founder decision on U-022.

### C4 Billing & Invoicing (SaaS): BLOCKED
- Implemented: none. Missing: SaaS invoices, payments, outstanding balances.
- Dependencies: C3; Q-21 (Leptron's own payment and accounting providers, unspecified).
- Evidence: no code or schema.
- Next action: Q-21 decision after C3.

### C5 Platform Health: NOT STARTED
- Implemented: none. Missing: aggregated health across cells, uptime record, error tracking view.
- Dependencies: P6 aggregated feed (counters exist, no export); Control Plane identity (exists).
- Evidence: no code or schema in `apps/control-plane`.
- Next action: ready to start on authorization (prior session judged it needs no owner decision); settle the aggregate-feed format with CX-16.

### C6 Support & Diagnostics: BLOCKED
- Implemented: none. Missing: support cases, time-limited support access grants (approved and audited in both planes), log inspection with scrubbing.
- Dependencies: Control Plane audit (Q-20 and CX-16 grant contract, both unapproved drafts); P2 and P7 in the cell.
- Evidence: no code or schema.
- Next action: approve CX-16 and Q-20.

### C7 Deployments & Versions: NOT STARTED
- Implemented: none. Missing: releases, cell versions, rollout plans, flag definitions.
- Dependencies: GitHub Actions (D-023); feature-flag values in P8 (not built) for flags.
- Evidence: no code or schema.
- Next action: ready to start on authorization for release and version tracking; flags wait for P8 flags.

### C8 Usage & Analytics: NOT STARTED
- Implemented: none. Missing: usage aggregation, module adoption; third item unresolved (U-005).
- Dependencies: allowlisted telemetry API from cells (not defined), C5.
- Evidence: no code or schema.
- Next action: define the telemetry contract with CX-16 before starting.

### C9 Resource Monitoring & Business Insights: BLOCKED
- Implemented: none. Missing: capacity indicators, comparison with targets, insight reports.
- Dependencies: C5, C8; capacity targets U-021 (open).
- Evidence: no code or schema.
- Next action: U-021 decision.

---

## 3. Business Core engines

### B1 Inventory & Rate Engine: IN PROGRESS
- Implemented: room types, rooms, per-night sellable inventory, holds with the full state machine (place, commit, release, expire, return) and recovery and reconciliation jobs, availability search, rate plans, nightly rates, min/max stay, closed-to-arrival, stop-sell, price calculation.
- Implemented since the audit (2026-12-01): the Setup screen in the hotel app (room types, rooms with bulk add and a floor, rate plans, nightly rates and stay restrictions with weekday filters, and a 28-night rate calendar), the API `weekdays` filter, and a rule that a room with a current or future stay cannot be removed or retyped (`inventory.room_in_use`).
- Missing: a screen for per-night sellable totals (API `PUT inventory` exists); derived inventory and yield rules (none defined in sources); maintenance blocks (O3); packages (Q-02); copying rates between plans or years.
- Dependencies: P1, P3, P8.
- Evidence: `modules/inventory` (1,907 lines), 13 routes, migration `20261129000100`; tests `b1-inventory` (12, including 12 concurrent holds for one room: exactly one wins; commit versus expiry; reconciliation), unit `inventory-stay-dates`. Validated live: availability and prices (13,000 for two nights), the 5th booking for a 4-room type did not hold a room, early check-out released nights, held counts matched reservations.
- Next action: a sellable-totals screen; yield rules when defined. (Night audit and daily closure: done 2026-12-02, see O1.)

### B2 Reservations Engine: IN PROGRESS
- Implemented: create, modify, cancel, no-show; confirm only after a B1 commit; room assignment and availability list; check-in and check-out; recovery and reconciliation jobs; idempotency and optimistic concurrency; staff-entered sources (walk-in, phone, email, direct); web screens (list, new reservation, detail).
- Missing: deposits, guarantees and the payment link (booking flows needing payment); group and multi-room bookings (Q-01); packages, add-ons, special requests (Q-02 to Q-04); OTA and online booking (B4); corporate bookings; cancellation penalties. A failed booking is still answered with `201`. Past-dated arrivals (D-2) now need a reason and the `reservation:create_backdated` permission and are audited; editing cannot move an arrival into the past (fixed and verified 2026-12-01).
- Dependencies: B1, B3, P3, M5 for payments.
- Evidence: `modules/reservation` (1,318 lines), 11 routes, migration `20261129000300`; test `b2-reservations` (12). Validated live: lifecycle transitions, double assignment refused, stale and missing `If-Match` refused, idempotent replay, future-arrival and cancelled check-in refused.
- Next action: Q-01 to Q-04 decisions before groups and add-ons; map `201` for a failed booking to a clearer status if the founder agrees.

### B3 CRM & Guest Profile: IN PROGRESS
- Implemented: guest profile create, read, update, deactivate and search; preferences (channel, language); consent per purpose and channel; stay-history read copy from reservation events; duplicate detection and merging (MFA-protected); access-request export and erasure; guest detail screen with stay history.
- Missing: corporate profiles; requests (Q-04); loyalty profile and communication history in the 360 view (M6, B5 absent); external CRM sync (Q-08); no preferences or consent screen in the hotel app (the word "consent" appears only on the guest page).
- Dependencies: P1, P2, P3.
- Evidence: `modules/crm` (1,111 lines), 9 routes, migration `20261129000200`; tests `b3-guests` (10), `data-request-export` (10). Validated live: guest created and linked to bookings and walk-ins; stay history showed the checked-out stay (browser check).
- Next action: corporate profiles after F3 design; preference and consent screens.

---

## 3b. Core engines awaiting decisions

### B4 Channel Manager: BLOCKED
- Implemented: none. Missing: inventory, rate and availability sync; reservation import; mapping; error handling.
- Dependencies: B1, B2, P4 connectors; OTA connectivity decision (open).
- Evidence: no module directory, schema or routes.
- Next action: founder decision on OTA connectivity.

### B5 Communication Engine: BLOCKED
- Implemented: none (consent records exist in B3). Missing: templates, multi-channel send, consent check before send, delivery tracking, chat.
- Dependencies: B3 (exists), P4, P5, P8; channel and provider choices (email, SMS, WhatsApp vendors) are paid external integrations needing approval; Q-14.
- Evidence: no module directory, schema or routes.
- Next action: approve providers and spending (D-025).

---

## 4. Property Operations

### O1 Front Desk Operations: IN PROGRESS
- Implemented: arrivals, departures and in-house views with attention flags; check-in with room-ready rule and recorded override; check-out with folio-balance rule and recorded exception (needs `folio:close`); room moves; registration record (Q-09 default); walk-ins that resume after failure; exceptions list; screens including the new dashboard.
- Implemented since the audit (2026-12-02): **Night audit and property business date** (TQ-04 option B): business-day record per property with stored time zone, central business calendar used by B2/F1/M5/M9; pre-audit findings with severity and resolution; durable audit runs (one at a time, retry-safe, stalled-run recovery, failure details); no-show processing and room-night posting without duplicates; one-transaction close with an insert-only, checksummed daily snapshot; reconciliation of folio postings against M5 records; overrides with permission and reason; closed-date posting rules (F1: `folio:posting:backdate`, reason, audited); Night audit screen. Record: [drafts/SPEC_O1_NIGHT_AUDIT.md](drafts/SPEC_O1_NIGHT_AUDIT.md).
- Hardened (2026-12-02): financial writes pass a database posting gate; the night audit freezes the day, computes the snapshot under the freeze and closes only if the freeze still holds; payment and refund mismatches are not overridable; tests `o1-nightaudit-consistency` (8), `posting-gate-sites` (3). Not verified: Linux, Node 26, CI, RDS.
- Missing: night-audit limits (no no-show fee, no recurring non-room charges, no POS/outlet or tax figures, figures computed just before the closing transaction so a posting in that instant is detected not prevented); upgrades, extending or shortening an in-house stay (B2 forbids; needs a rate decision); early check-in and late check-out as fees or time rules (no policy); shifts and cashiering (Q-10); kiosk (Q-11); key issuance (O5); regulatory submissions (Q-19). Observation: `walk_in_failed` hides the reason.
- Dependencies: B1, B2, B3, F1, M5, O2, P5.
- Evidence: `modules/frontdesk` (872 lines), 10 routes, migration `20261130000200`; tests `o1-frontdesk` (15), web `FrontDeskPanel` (2) and browser check. Validated live: dirty-room refusal and override recorded (`fd_exception`), balance refusal then exception, walk-in for a suite.
- Evidence (night audit, 2026-12-02): migrations `20261201000100`, `20261202000100`; tests `o1-nightaudit` (12) and `o1-nightaudit-engine` (21: findings, overrides, failure and retry, atomic rollback, duplicate no-show, stalled-run recovery, simultaneous attempts, snapshot immutability and tamper detection, closed-date rules, Kolkata/Honolulu/UTC midnight transitions), unit `nightaudit-figures` (7), web `NightAuditPanel` (11), browser journey 25/25.
- Next action: owner decisions on Q-10 and the early/late policies; map error codes to clear messages.

### O2 Housekeeping Management: IN PROGRESS
- Implemented: room status (dirty, clean, inspected); tasks (checkout generated from check-out events, stayover, deep clean); assignment; start, complete, inspect (approve or reject); lost and found; board and my-tasks; screen.
- Missing: linen and amenities; productivity reports; staff device approach (Q-12); service requests (Q-05). Only 5 integration tests (thinnest coverage of the business modules); no specification document exists in `docs/drafts`.
- Dependencies: B2, P1, P2.
- Evidence: `modules/housekeeping` (956 lines), 13 routes, migration `20261129000700`; test `o2-housekeeping` (5), browser check. Validated live: check-out created a dirty room and a checkout task (event driven); start, complete, inspect made the room inspected.
- Next action: write the O2 specification; add tests for assignment, rejection, lost and found.

### O3 Maintenance Management: NOT STARTED
- Implemented: none. Missing: issues, work orders, SLA, technician assignment, room blocking (feeds B1 availability), preventive maintenance.
- Dependencies: O4 first (required), B1, P3.
- Evidence: no module directory, schema or routes.
- Next action: build O4 first; ready on authorization.

### O4 Engineering Assets: NOT STARTED
- Implemented: none. Missing: asset register, location, warranty and AMC, history, utilization.
- Dependencies: P1, P5.
- Evidence: no module directory, schema or routes.
- Next action: ready to start on authorization.

### O5 Security Management: BLOCKED
- Implemented: none. Missing: door-key issuance, CCTV integration, incidents, restricted audit view.
- Dependencies: B2, P4, P7; door-lock vendor selection; Q-13 CCTV scope.
- Evidence: no module directory, schema or routes.
- Next action: vendor and scope decisions.

### O6 Guest Experience (Mobile App): BLOCKED
- Implemented: none. Missing: digital check-in, hotel info, service requests, F&B ordering, chat, bill review.
- Dependencies: B2, B3, F1, M1 (blocked), M5, O2, P5; app approach (PWA or native) deferred; Q-14 content owner, Q-05.
- Evidence: no code (the hotel web app is staff-only).
- Next action: guest-app approach decision, after M1.

---

## 5. Commercial, outlets and intelligence

### M1 POS (F&B & Outlets): BLOCKED
- Implemented: none. Missing: outlets, menus, orders, kitchen tickets, billing, room posting, shifts, POS reports.
- Dependencies: F1, M5, B2 (exist); F6 (blocked); M2 (not started); Q-22, Q-10, Q-11.
- Evidence: no module directory, schema or routes.
- Next action: unblock F6, build M2.

### M2 Inventory & Procurement: NOT STARTED
- Implemented: none. Missing: items, recipes, suppliers, purchase orders, goods receipt, transfers, adjustments, wastage, low-stock alerts.
- Dependencies: P1, P3 (both exist).
- Evidence: no module directory, schema or routes.
- Next action: ready to start on authorization.

### M3 Banquets & Events: BLOCKED
- Implemented: none. Missing: leads, event spaces, proposals, contracts, execution, settlement.
- Dependencies: B2, F1, B3, P5 (exist); F2 (blocked); Q-23.
- Evidence: no module directory, schema or routes.
- Next action: unblock F2.

### M4 Revenue Management: BLOCKED
- Implemented: none (ADR and RevPAR are reported by M9, not M4). Missing: forecasting, competitor rates, dynamic pricing, recommendations.
- Dependencies: B1, B2 (exist), P4; Q-24 (auto-apply or approval), Q-25 (competitor rate source).
- Evidence: no module directory, schema or routes.
- Next action: Q-24 and Q-25 decisions.

### M5 Payment Management: IN PROGRESS
- Implemented: offline payments (cash, card terminal, bank transfer), provider-neutral online payments with a local test provider, refunds capped under concurrency (MFA-protected), automatic folio postings, payment screen. A Razorpay adapter exists and was tested against a local double only.
- Missing: any real gateway in use (blocked by approval); provider webhooks through P4; settlement reconciliation; deposits and pre-authorization at booking (and therefore prepayment of nights not yet charged); saved cards (D-022); multi-currency (U-014). Overpayments are rejected under a per-folio lock, and payments are dated in the property time zone (D-3 and D-1, fixed and verified 2026-12-01).
- Dependencies: P4, P7, F1.
- Evidence: `modules/payment` (1,010 lines), 5 routes, migration `20261129000600`; test `m5-payments` (6), unit `payment-providers`. Validated live: cash and card payments captured and posted to the folio; validation of zero, negative, text, 5-decimal amounts.
- Next action: a live gateway decision (needs approval); deposits and prepayment need their own decision (overpayment is rejected for now).

### M6 Loyalty Management: BLOCKED
- Implemented: none. Missing: membership, tiers, accrual, redemption, expiry.
- Dependencies: B3, F1 (exist); Q-26 (qualifying spend and financial treatment) open.
- Evidence: no module directory, schema or routes.
- Next action: Q-26 decision.

### M7 Marketing & Campaigns: BLOCKED
- Implemented: none. Missing: segments, campaigns, sending, performance, conversion.
- Dependencies: B3, B2 (exist); B5 (blocked).
- Evidence: no module directory, schema or routes.
- Next action: unblock B5.

### M8 Reputation Management: BLOCKED
- Implemented: none. Missing: review aggregation, sentiment, alerts, recovery tracking.
- Dependencies: B3, P4; B5 (blocked); Q-27 review sources.
- Evidence: no module directory, schema or routes.
- Next action: Q-27 decision.

### M9 Reports & Analytics (BI): IN PROGRESS
- Implemented (initial scope): read models from B2, F1, M5, O2, B3 events; versioned KPI catalogue; property dashboard; five reports (occupancy/ADR/RevPAR, revenue, payments, housekeeping, guests) with CSV and formula-injection protection; saved report definitions; permission-aware sections; dashboard and Reports screens.
- Missing: historical backfill; room history for past days; forecast reports; tax-inclusive revenue (F6); scheduled and background reports; `report.generated` event; BI export; F&B, maintenance and inventory reports; reconciliation with F5. Revenue, payments and occupancy now agree with the folios across the local-midnight boundary (D-1, verified 2026-12-01 with hand-computed figures); read models are eventually consistent, so a figure read immediately after an operation can lag by moments.
- Dependencies: source modules (exist for the initial scope).
- Evidence: `modules/reports` (1,533 lines), 7 routes, migration `20261130000100`; tests `m9-reports` (14), unit `reports-decimal` (5), web `ReportsPanel` (2). Validated live: occupancy 33.33 %, ADR 9,250, RevPAR 3,083.3333, payments 6,250 agreed across dashboard and reports; read-model rows matched source rows.
- Next action: backfill design; scheduled reports (Q-08, U-002).

---

## 6. Finance & Accounting

### F1 Folio Management: IN PROGRESS
- Implemented since the audit (2026-12-02): manual charge or allowance may be posted to an earlier closed business date only with `folio:posting:backdate` (fresh MFA) and a reason, audited as `folio.posting.backdated`; a later date is refused; reversals and transfers post on the open date.
- Implemented: one folio per reservation opened at check-in; automatic room charges from nightly rates (property-date aware); manual charges; allowances with reason; reversal (once); transfer (once); summary; close at zero balance; folio screen. Postings are append-only.
- Missing: taxes (F6; every posting is `tax_status = not_calculated`); folio structures beyond one per reservation (Q-28); approval of adjustments (Q-15 rules); POS and event postings; multi-currency; receivables for a balance left open at check-out (F3). All postings are dated in the property time zone and a folio cannot close while a payment is in flight (D-1 and D-3, fixed and verified 2026-12-01).
- Dependencies: B2, M5, F6 (blocked).
- Evidence: `modules/folio` (887 lines), 6 routes, migrations `20261129000400`, `000500`; test `f1-folios` (7). Validated live: balances exact at every step, reversal-twice refused, closed folio refuses postings, all folios equal the sum of their postings.
- Next action: taxes with F6 (blocked on regional decisions); folio structures (Q-28).

### F2 Billing & Invoicing (hotel): BLOCKED
- Implemented: none. Missing: bills, taxes and charges, discounts, formats, e-invoicing.
- Dependencies: F1 (exists); F6 (blocked); P4, P5, P8; Q-29, U-013 to U-015.
- Evidence: no module directory, schema or routes.
- Next action: tax and invoice-format decisions.

### F3 Accounts Receivable: BLOCKED
- Implemented: none (a folio can be left open with a balance; nothing tracks receivables). Missing: credit management, statements, follow-up, aging.
- Dependencies: F2 (blocked), F1, M5, B3; Q-32 AR treatment.
- Evidence: no module directory, schema or routes.
- Next action: unblock F2; decide Q-32.

### F4 Accounts Payable: BLOCKED
- Implemented: none. Missing: supplier bills, approvals, payments, aging, reconciliation.
- Dependencies: M2 (not started), P3; Q-15 finance rules; Q-30 matching rules.
- Evidence: no module directory, schema or routes.
- Next action: Q-15 and Q-30 decisions, then M2.

### F5 General Ledger: BLOCKED
- Implemented: none. Missing: chart of accounts, journals, reconciliation, period closing, statements.
- Dependencies: F1 (exists), F2, F3, F6 (blocked), M5; U-014 and U-015 block the design.
- Evidence: no module directory, schema or routes.
- Next action: legal-entity and currency decisions.

### F6 Tax Management: BLOCKED
- Implemented: none. Missing: tax rules, mapping, calculation, returns, compliance.
- Dependencies: P8 (exists); template content U-013, U-014, U-015 (regional decisions).
- Evidence: no module directory, schema or routes; F1 and M9 both record that tax is absent.
- Next action: founder and tax-advisor input on launch-market rules.

### F7 Payroll Management: NOT STARTED
- Implemented: none. Missing: employee master, attendance, salary structure, payroll processing, payslips.
- Dependencies: P2, P5 (exist); F5 posting is a later extension. No explicit blocker is recorded in the map; statutory payroll rules by region are not specified (not verified as a blocker).
- Evidence: no module directory, schema or routes.
- Next action: confirm scope and regional rules before authorizing.

### F8 Expense Management: BLOCKED
- Implemented: none. Missing: claims, approvals, reimbursements, reports.
- Dependencies: P3, P5 (exist); Q-15 finance separation-of-duties rules block approvals.
- Evidence: no module directory, schema or routes.
- Next action: Q-15 rules.

---

## 7. AI Workforce

### A1 AI Workforce (Leptron AI): BLOCKED
- Implemented: none. Missing: agents, natural-language interface, automation, recommendations, anomaly detection, reports.
- Dependencies: P2, P3, P7 and the APIs of modules it acts on (most absent); model provider; U-020; Q-31 (which actions need human approval). Tier 7.
- Evidence: no module directory, schema or routes; no model-provider code.
- Next action: choose provider and settle Q-31 after the modules it uses exist.
