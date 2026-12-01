# HOS Current State

**Last updated:** 2026-12-02 (night audit engine added; see Checkpoint 10). Earlier: 2026-11-29 (Phase 1 engineering scope complete and verified locally; contracts and plans drafted for approval; external gates open; working tree uncommitted, awaiting review)
**Update this file** at the end of every task that changes decisions, the repository state or the milestone status.

## Repository state
- **Contents:** approved documentation, plus (uncommitted) the engineering monorepo (`apps/api`, `apps/web`, `packages/shared`, `packages/config`, CI workflow) and the Phase 1 Platform Foundation in `apps/api`: bootstrap and migrations (`apps/api/db`), the kernel (`src/kernel`), modules P1–P8 (`src/modules`) and the trusted entry points (`src/platform`: HTTP API, worker, webhooks, operations). Also uncommitted: a minimal local Control Plane (`apps/control-plane`, `apps/control-plane-web`) provisioning organizations and properties into the cell, a hotel web workspace, and local tooling (`tools/local`, `tools/dev-identity`); see [tools/local/README.md](tools/local/README.md). No hotel business modules, no infrastructure.
- **Governance:**
  - [PROJECT_RULES.md](PROJECT_RULES.md)
  - [CLAUDE.md](CLAUDE.md)
  - [docs/DECISION_LOG.md](docs/DECISION_LOG.md)
- **Product scope:**
  - [docs/blueprint/HOS_MASTER_PRODUCT_ARCHITECTURE.png](docs/blueprint/HOS_MASTER_PRODUCT_ARCHITECTURE.png)
  - [docs/blueprint/BLUEPRINT_INTERPRETATION.md](docs/blueprint/BLUEPRINT_INTERPRETATION.md)
  - [docs/blueprint/UNRESOLVED_BLUEPRINT_DETAILS.md](docs/blueprint/UNRESOLVED_BLUEPRINT_DETAILS.md)
- **Technical architecture:** [docs/architecture/TECHNICAL_ARCHITECTURE.md](docs/architecture/TECHNICAL_ARCHITECTURE.md)
- **Module map (APPROVED 2026-11-26):** [docs/architecture/HOS_MODULE_MAP.md](docs/architecture/HOS_MODULE_MAP.md)
- **Tenancy and data conventions specification (APPROVED IMPLEMENTATION BASELINE, revision 2.1, 2026-11-26):** [docs/architecture/TENANCY_AND_DATA_CONVENTIONS.md](docs/architecture/TENANCY_AND_DATA_CONVENTIONS.md)
- **Validation harness for that specification:** [docs/architecture/validation/tenancy-2.1-sql-harness/](docs/architecture/validation/tenancy-2.1-sql-harness/README.md)
- **Remote:** https://github.com/Leptron-Inc/HOS (branch `main`, at `1b10743`: the Phase 1 P1–P8 checkpoint, pushed 2026-11-27).
- **Not yet on the remote (nothing staged):** the Phase 1 closure changes (items A–H, see [PHASE1_CLOSURE_REPORT.md](PHASE1_CLOSURE_REPORT.md)). Committing and pushing need explicit authorization.

## Approved decisions
| Range | Subject |
|---|---|
| D-001 – D-011 | Blueprint interpretation, domain separations, Finance, AI Workforce and payment contract rules |
| D-012 | Regional provisioning driven by the Control Plane |
| D-013 | Global scalability and capacity (no arbitrary capacity limits) |
| D-014 – D-024 | Technical architecture: modular monolith with separate Control Plane; TypeScript, NestJS, React, Vite; PostgreSQL on RDS; shared database per cell with row-level security; outbox with SQS; cells starting with one; Control Plane allowlist; four identity realms; no raw card numbers; OpenTofu and GitHub Actions; lean dev environment |
| D-025 | AWS-only infrastructure and spending policy |

The full text is in [docs/DECISION_LOG.md](docs/DECISION_LOG.md).

## Approved engineering baseline (founder, 2026-11-26)
The founder explicitly approved:
- the complete **46-module structure** of the [module map](docs/architecture/HOS_MODULE_MAP.md);
- the ownership rulings **MM-01 to MM-16**;
- the **implementation tiers** (module map §7);
- the **blueprint-to-module reconciliation** (module map §10): 46 tiles map to 46 modules, there are 45 distinct names (the two "Billing & Invoicing" tiles, F2 and C4, D-009), 256 of 256 readable capabilities are mapped, and unreadable items stay as U-001 to U-005;
- D-001 to D-025, which are unchanged.

The founder then approved the **tenancy and data conventions specification, revision 2.1, as the implementation baseline** (2026-11-26). Its §11 tooling and parameter choices remain provisional, and its open questions TQ-01 to TQ-07 remain open.

**The MM rulings are not D-numbered decisions.** Recording them as D-026 or later needs separate authorization.

## Approved vs pending
| Approved (binding now) | Pending (not binding until approved) |
|---|---|
| D-001 to D-025 | The tenancy specification's §11 tooling and parameter choices (provisional recommendations) |
| Module structure, ownership (MM-01 to MM-16), tiers, reconciliation | Detailed contracts in the module map: entity and field names, API paths, event names, permission names, and every item marked "proposed", until their own specifications are approved |
| Tenancy and data conventions specification, revision 2.1 (implementation baseline) | The events and outbox, security and audit, Control Plane–cell contract, identity and authorization, and configuration specifications (not yet written) |
| | A repository specification recording the tooling choices (not yet written) |
| | "Recommended" items in TECHNICAL_ARCHITECTURE.md, until a specification or the founder confirms them |

## Open decisions
- **Identity provider.** AWS Cognito is under evaluation: quotas, regional availability, authentication features and exit strategy. Documentation-based evaluation against the HOS contract (2026-11-29, draft): [docs/drafts/IDENTITY_PROVIDER_COGNITO_EVALUATION.md](docs/drafts/IDENTITY_PROVIDER_COGNITO_EVALUATION.md).
- **Initial production region** (U-012, U-020).
- **Availability, recovery and capacity targets** (U-021).
- **OTA connectivity and payment gateways**, pending customer and market research.
- **Environment sizing and actual AWS spend**, pending budget verification and approval.
- **Blueprint and product open items** U-001 to U-022 in [UNRESOLVED_BLUEPRINT_DETAILS.md](docs/blueprint/UNRESOLVED_BLUEPRINT_DETAILS.md).
- **Module map questions** Q-01 to Q-33 (module map §9); Q-32 and Q-33 are the newest.
- **Tenancy specification questions** TQ-01 to TQ-07, and its six **provisional recommendations** in §11 (founder review 2026-11-26): Kysely, decimal.js with Temporal, and tenant-prefixed routes are recommended; `numeric(38, 4)` is conditional on financial validation; the 24-hour idempotency expiry is a default subject to per-operation needs; the migration runner is not selected until a comparison is done. None is an approved contract.

## Infrastructure spending restrictions (D-025)
- AWS is the only cloud. No Supabase.
- Credits: USD 10,000; use them carefully. Their expiry date and exclusions are **not yet verified**.
- **No AWS resource may be created and no paid charge incurred without explicit founder approval.**
- No out-of-pocket infrastructure spending before a suitable client is secured, unless separately approved.
- After the credits are used up, infrastructure grows only from customer revenue or separately approved funding.
- CI must stay within the GitHub Actions free allowance unless spending is approved.

## Current engineering milestone
**Milestone 1, Platform Foundation:** **in progress.** Step 1 (monorepo, boundary rules, CI) and the Phase 1 implementation of P1–P8 are implemented and verified locally, awaiting founder review; nothing is committed, and the CI workflow has not yet run on GitHub. Technical architecture §15 step 7 (Control Plane provisioning client) exists as a local, provisional implementation (`apps/control-plane`, contract draft CX-16); steps 8–9 (OpenTofu, AWS environment) are not started. The Tier 0 build order is in [HOS_MODULE_MAP.md §7.1](docs/architecture/HOS_MODULE_MAP.md#71-tier-0-bootstrap-sequence).
- **Plan:** [TECHNICAL_ARCHITECTURE.md §15](docs/architecture/TECHNICAL_ARCHITECTURE.md#15-proposed-first-milestone-platform-foundation-not-started).
- **Steps 1–8** need no AWS resources.
- **Step 9** needs founder approval of AWS spending.

## Phase 1 Platform Foundation (implemented 2026-11-27, not committed)

The founder's Phase 1 mandate authorized implementing P1–P8. Implemented in `apps/api` (see the Phase 1 report for file-level detail):

| Module | Implemented |
|---|---|
| L0 kernel | Versioned bootstrap (cluster revisions 0001 = validated block 01, 0002 system roles; database revisions 0001 = block 02, 0002 audit/eventing schemas); 14 migrations (blocks 03–07 unchanged, one completing P1, then one per module); migration runner and lint; request context (factory, async-local store, deep-frozen); tenant transaction (`set_config` as first statement, B-07 manifest check, nested-transaction refusal, broken-connection destruction); pre-tenant lookups |
| P1 Multi-tenant | Organizations, properties (provisioning only, Control Plane IDs, idempotent), departments, version history, RLS on every tenant table, isolation tests |
| P2 Identity & access | Generic JWT/JWKS credential verifier (no provider chosen), principals per realm, roles from a permission registry, assignments at organization/property/department scope, grant cache with invalidation, invitations, session revocation, service identities, denial recording |
| P3 Events & workflow | Outbox writer, relay, local queue adapter (SQS-like), consumers with inbox, retries with backoff, dead letters with audited replay, versioned event contracts, workflow definitions/instances/history, approvals, scheduled tasks, event triggers, permission boundaries |
| P4 Integration Hub | Versioned connector catalogue (signed webhook, HTTP endpoint), lifecycle with separate activation permission, credential references with a local encrypted secret store, health checks, outbound retries/circuit breaker/rate limit, webhook intake (lookup function, signature first, deduplication), integration logs |
| P5 Documents | Documents per class and scope, append-only versions, encrypted local storage adapter, streamed downloads, audited sensitive reads, metadata search, retention from P8 settings, deletion lifecycle with tombstones |
| P6 Observability | Structured redacting logger, request and correlation IDs, W3C trace context, metrics registry, operations port (metrics, diagnostics), error fingerprints, background job gauges, readiness and liveness |
| P7 Security & compliance | Hash-chained audit writer and tenant audit API with chain verification, system security log with aggregation and full-fidelity mode, data-subject erasure (P2 participant), integrity monitor (E-46 items 4 and 5), security headers, rate limiting, strict input validation |
| P8 Configuration | Setting registry with schemas and explicit override levels, template snapshots via provisioning, organization and effective-dated property overrides, inheritance with template locks, versions and change history, cache invalidation, configuration version for E-43 provenance |

**Verified locally:** Windows (Node 26.13.1, PostgreSQL 18.4): format, lint, typecheck, build, module boundaries (planted violations caught), migration lint, 71 unit tests, 105 integration tests on a freshly bootstrapped and migrated database per run. Linux (Docker, node:26-bookworm, PostgreSQL 18.7): the same suite, plus a process-level smoke test (CLI bootstrap and migrate, API and worker processes, health, metrics, real SIGTERM).

**Provisional choices made during Phase 1 (each needs founder confirmation or its specification):**
- Migration runner: the in-repository runner (one of the two candidates in tenancy specification §11 item 2); files are plain SQL.
- System roles `hos_relay`, `hos_monitor`, `hos_lookup_integration` and their policies (`relay_access`, `monitor_read`): the events and the security and audit specifications are not written.
- Real P2, P3, P4, P5, P7 and P8 table shapes, event names, permission names and API paths (the module map's proposed names; owning specifications not written).
- Service identities authenticate through a trusted issuer (OAuth client credentials) mapped to an `iam_user` principal; no key or secret is stored.
- Invitation acceptance runs under a P2 platform identity in the named organization, authorized by the 256-bit single-use token (the identity specification must confirm this pre-membership path).
- Dependencies added: `jose` 6.2.18, `zod` 4.6.7, `@types/express` 5.0.6 (all MIT).
- Migrations are forward-only (approved rule G-01); recovery is a forward fix (G-10). The mandate's "reversible where possible" is met only through N-1 code compatibility.

**Phase 1 closure (2026-11-27, working tree, uncommitted).** Details, evidence and reproduction: [PHASE1_CLOSURE_REPORT.md](PHASE1_CLOSURE_REPORT.md); AWS configuration and IAM: [apps/api/AWS_ADAPTERS.md](apps/api/AWS_ADAPTERS.md).

| Item | Status |
|---|---|
| A. MFA for privileged operations (API and background work) | Implemented and verified locally; real MFA depends on the identity provider issuing `amr`/`acr` and `auth_time` (D-021 open) |
| B. Access-request review, fulfilment and secure export | Implemented and verified locally (local encrypted storage) |
| C. Cross-instance permission and configuration invalidation | Implemented and verified locally with two independent instances |
| D. Security-log operations interface (reads, verification, durable full-fidelity rules) | Implemented and verified locally; grant contract provisional (CX-16 not written) |
| E. S3 + KMS document storage | Implemented; tested against a local test double only; externally unverified |
| F. SQS FIFO queue adapter | Implemented; tested against a local test double (including the real outbox and consumers); externally unverified |
| G. Secrets Manager secret store | Implemented; tested against a local test double only; externally unverified |
| H. CloudWatch log export, OTLP trace export | Implemented; tested against local doubles only; externally unverified |

**Verified locally, on both Windows and Linux** (Docker, PostgreSQL 18.7): format, lint, typecheck, build, module boundaries, migration lint (18 migrations), 77 unit and 141 integration tests. On Linux also a production-mode process smoke test.

**Still open (external gates, not complete):** Amazon RDS behaviour; CloudTrail, break-glass access and the remaining E-46 items 1–3; real AWS testing of E–H (no resources created, D-025); the identity provider decision (D-021); the Control Plane–cell contract (security-operations grant format); an independent security review; CI on GitHub for these changes.

**Final closure pass (2026-11-28).** A re-check of the Phase 1 mandate's P1–P8 lists and the module map found two remaining in-scope gaps, now fixed:
- **P2 machine realm was untested.** Added an end-to-end test: a service identity acts only through its assigned roles, within its property and organization; a staff token with the same subject is a different principal; one registered against a staff issuer is refused (`realm_mismatch`); deactivation revokes it at once; every refusal is in the security log.
- **P6 export loss was invisible.** CloudWatch log and OTLP trace export counters (buffered, sent, dropped, failed batches) are now exposed on the metrics endpoint through a registry collector (`kernel/observability/metrics.ts`, `platform/platform-services.ts`); confirmed on a running API.

- **Security fix (internal review, 2026-11-29):** an authentication time in the future (beyond 60 s of clock skew) no longer counts as fresh MFA, in the cell (`modules/iam/public/mfa-policy.ts`) and the Control Plane (`apps/control-plane/src/http/operator-auth.guard.ts`). Low severity: the token must still be signed by a trusted issuer. Regression tests added to both.
- **Provider-neutral claim checks (2026-11-29):** per-issuer `audienceClaim` (`aud` or `client_id`) and `requiredClaims` (for example `token_use: access`) in the cell's credential verifier and configuration, so providers whose access tokens name the client instead of an audience (Cognito) can be trusted without accepting ID tokens. 12 unit tests (`test/unit/credential-verifier-claims.test.ts`).
- **Control Plane operator sign-in (2026-11-29):** the same claim checks (`CP_OPERATOR_AUDIENCE_CLAIM`, `CP_OPERATOR_REQUIRED_CLAIMS`), in a unit-tested `operator-token.ts` (4 tests). The Control Plane's database tests now run as `test:integration`, so CI runs them (they were skipped before).
- **RDS facts verified (2026-11-29):** PostgreSQL 18 is generally available on RDS (18.1–18.7) with `pgaudit`; recorded in the AWS validation plan.
- **Drafts awaiting founder approval (2026-11-29), in [docs/drafts/](docs/drafts/):** Cognito evaluation; CX-16 Control Plane–cell contract; Q-20 Control Plane audit contract; E-46 privileged-access controls specification; AWS validation plan with cost estimate and draft IAM policies; independent security review package. None is approved or binding.

**Verified on Windows and Linux (2026-11-29), identical results:**

| Check | Windows (PostgreSQL 18.4) | Linux (Docker `node:26-bookworm`, PostgreSQL 18.7, throwaway containers) |
|---|---|---|
| Format, lint, typecheck, build, module boundaries (229 modules), migration lint (18) | Pass | Pass (after a frozen-lockfile install) |
| Unit | api 90/90, shared 14/14, web 14/14, control-plane-web 2/2 | Same |
| Integration | api 142/142 (15 files), control-plane 5/5 | Same |

The Control Plane → cell workflow also ran end to end against the running API, worker and both web apps (2026-11-28). The internal review is not an independent security review.

**Not implemented, by decision:** items that need an unwritten specification or an open decision: a separate KMS key for sensitive document classes and presigned download URLs (P5 protection model, proposed); document templates and signatures (Q-17); regional templates and their publication (D-012, U-012 to U-020, Control Plane–cell contract); alert rules and incident records (CloudWatch, D-025); an integrity-violation event or security-log outcome (security and audit specification). Violations already raise `hos_integrity_violations_total` and an error log.

**Outstanding gates:**
- **Founder decision:** identity provider (D-021; MFA is enforced but inert until a provider issues `amr`/`auth_time`); approval of the CX-16, Q-20 and E-46 drafts (or explicit deferral of E-46 items 1–3); approval of the AWS validation plan (D-025 spend, account, region); authorization to commit and push.
- **AWS approval (D-025):** Amazon RDS validation; real tests of S3/KMS, SQS FIFO, Secrets Manager, CloudWatch; Cognito end-to-end MFA test; CloudTrail, break-glass and protected database logs (E-46 items 1–3).
- **Engineering, after those approvals:** identity-provider sign-in in both web apps and the Control Plane guard's `client_id`/`token_use` handling; E-46 chain-head export (L-6) and alert routing; GitHub CI on the final changes (needs a push).
- **External review:** independent security review (package: [docs/drafts/SECURITY_REVIEW_PACKAGE.md](docs/drafts/SECURITY_REVIEW_PACKAGE.md)).

**Phase 1 status: engineering scope complete and verified locally; NOT declared complete** until the external gates above close and the founder reviews it. It is not production-ready.

## Post-Phase 1 execution (founder mandate 2026-11-29)

**Checkpoint 2 (2026-11-29, branch `phase1-closure`):**
- **Sign-in (implemented, verified locally):** provider-neutral OAuth 2.0 authorization code flow with PKCE in both web apps (`@hos/shared` `oidc.ts`, `oidc-session.ts`): access tokens in memory only, one-time round-trip data only in sessionStorage, same-origin return paths only, refresh before expiry, provider sign-out. The development identity service (`tools/dev-identity`) now implements authorize (sign-in page with an MFA choice), token (PKCE checked, single-use codes, rotating refresh tokens that keep the original `auth_time`/`amr`) and logout. Cognito is a configuration preset (`cognitoOidcConfig`, `VITE_OIDC_PROVIDER=cognito`). **Evidence:** 27 shared unit tests; headless Edge run of both apps (9 checks: PKCE sign-in, no token in storage, reload, operator re-prompt, MFA refusal, sign-out, hotel workspace, silent re-sign-in); protocol probes (unregistered redirect, missing PKCE, wrong verifier, code reuse, refresh-token reuse all refused). **Not verified:** real Cognito (needs the AWS validation run).
- **Defects found and fixed:** the sign-in page's `form-action` policy blocked the redirect back to the app (caught by the browser run); `start-all.ps1` started duplicate stacks over running ones (now refuses when ports are busy).
- **Specifications drafted (for approval):** B1 Inventory & Rates (prerequisite of B2), B3 Guest Profiles, B2 Reservations, O1 Front Office, in `docs/drafts/SPEC_*.md`. Implementation follows the approved tier order B1 → B3 → B2 (Tier 2); O1 is Tier 3 and needs F1, M5, O2 first. Open decisions: Q-01 to Q-04, Q-07, Q-09, Q-10, Q-32, penalty and guarantee rules.
- **AWS validation environment (not applied):** OpenTofu definitions in `infra/aws-validation` (validated with OpenTofu 1.13.10, `tofu validate` only; no AWS call), scripts in `tools/aws-validation` (plan, apply with a mandatory approval reference and typed confirmation, verify, teardown with a tag sweep).
- **Runbooks (draft):** `docs/runbooks/`: deployment and rollback, migrations, backup and restore, incident response. Steps needing infrastructure that does not exist yet are marked.
- **Validation (Windows):** format, lint, typecheck, build, boundaries; unit api 90, shared 27, web 14, control-plane 4, control-plane-web 2; integration api 142, control-plane 5.

**Checkpoint 3 (2026-11-29): B1 Inventory & Rate Engine implemented and verified locally** (`apps/api/src/modules/inventory`, migration `20261129000100_inventory_and_rates.sql`):
- Room types and rooms (history kept), nightly sellable inventory (`inv_allocation`: override or active-room count, `held` counter), rate plans (history), nightly rates (`numeric(38,4)`, exact decimal sums), restrictions (min/max stay, closed to arrival, stop sell), availability search with bookability reasons, HTTP API under `/v1/organizations/{org}/properties/{property}/` (room-types, rooms, inventory, availability, rate-plans, rates, restrictions).
- Holds: the §6.1 state machine (held → committed → returned; held → released; held → expired) as conditional updates in one transaction with the counter change; commit refuses an expired hold by the database clock; idempotent by hold ID; internal interface for B2 (no HTTP route).
- Worker jobs: hold expiry (cross-tenant listing by the relay role, each hold expired in its own tenant context) and 15-minute reconciliation (counters versus active holds; mismatches raise `hos_inventory_reconciliation_mismatches` and an error log, never silently corrected). History tables added to the integrity monitor's audit cross-check.
- Database dates are now returned as calendar-date strings (pool type parser), never shifted by time zone.
- **Tests (all passing, B1 file run three times):** 11 integration tests: idempotent create and key reuse, duplicate code 409, pricing and restrictions, cross-tenant 404 and foreign room type refused, total below held refused, **last room: 12 concurrent holds, exactly 1 succeeds**, **commit versus expiry: commit after expiry never succeeds and rooms are returned exactly once (5 rounds, concurrent commits and expiries)**, commit versus release exactly one wins, idempotency and reuse refusal, no partial reduction across nights, other organization cannot see or change holds, consistency after cancellation and release with reconciliation detecting tampering, recovery through the worker expiry job with audited transitions. 3 unit tests for dates and exact amounts.
- **Totals:** integration 153/153 (16 files), API unit 93/93; format, lint, typecheck, boundaries, migration lint (19) pass.
- **Live:** migration applied to the local `hos_dev` database; room type, rooms and availability exercised through the running API.
- **Defect fixed:** the system organization-administrator role stored its permission list at provisioning, so organizations provisioned before a module existed could never use it (the role is immutable). It now resolves to every assignable permission in the current catalogue; regression test added.
- **Browser check in the repository:** `tools/local/browser-check.mjs` (9 checks, Chrome/Chromium/Edge or `HOS_BROWSER`, provisions its own data): all 9 pass. Not yet wired into GitHub CI (needs the whole stack in a CI job).
- **Stale processes:** `stop-all.ps1` now also stops leftover stack processes on the stack's ports; verified with the PID record removed (6 leftovers stopped, ports freed).
- **Totals now:** integration 154/154, API unit 93/93.
- **Not yet:** B1 screens in the hotel web app; B3 and B2; the pull request (not opened; CI runs only on pull requests).

**Checkpoint 4 (2026-11-29): B3 Guest Profiles and B2 Reservations implemented and verified locally.**
- **B3** (`modules/crm`, migration `20261129000200_guest_profiles.sql`): organization-scoped profiles (personal columns classified and erasable), preferences, validation, audited reads (`crm.audit_guest_reads`, default on), append-only consent per purpose and channel, duplicate detection (email, phone, name with date of birth; never automatic), staff merge (Q-07 default: versions checked, rows locked in id order, survivor fills only gaps, consent history read across merged profiles, merges recorded and audited), stay history read copy from B2 events, P7 access export and erasure for `guest` subjects. Erasure pseudonymizes and keeps consent evidence and stay references; it is deferred while a stay is pending, confirmed or in house.
- **B2** (`modules/reservation`, migration `20261129000300_reservation_lifecycle.sql`): create (ID derived from the Idempotency-Key, stored request fingerprint), pending → confirmed only after B1 commits the hold (conditional on that hold), one hold replacement when a hold expires during confirmation, modify (new hold first, old returned after; compensation on failure), cancel, no-show, room assignment (unique room-night rows in the database), check-in, check-out, front-desk lists, recovery job (pending processes and owed inventory hand-backs) and reconciliation job (reservations against B1 holds), guest-merge follower. Every change is a version-checked, audited update.
- **Tests:** B3 10 integration tests; B2 12 (full lifecycle over HTTP with audit trail and stay history, idempotent replay and key reuse, cross-tenant, last-room race of 8, concurrent cancellations, concurrent modifications, concurrent room assignment, no-show, crash after hold placement recovered, hold expiry during confirmation, crash during inventory hand-back recovered, merge follow-through). B2 file passed three consecutive runs.
- **Totals:** integration 176/176 (18 files), API unit 93/93; format, lint, typecheck, boundaries, migration lint (21) pass.
- **Hotel web workspace (implemented and demonstrated):** per property, tabs for front desk (arrivals, departures, in house by date), reservations (filter by status and arrival), new reservation (availability search → room type and rate → guest find or create → booking) and guests (search, profile, stay history, consent, possible duplicates); reservation detail with room assignment (only rooms free for the stay, from `GET …/reservations/{id}/available-rooms`), check-in, check-out, cancel, no-show. All values come from the API; API problem codes are shown. 2 component tests.
- **Seeded data and end-to-end demonstration:** `tools/local/seed-hotel.mjs` (2 room types, 6 rooms, rate plan with 120 days of rates, 3 guests, 3 reservations, one in house) and `tools/local/browser-check.mjs` now drives the whole journey in a real headless browser: **16/16 checks pass** (9 sign-in and security checks, then front desk, availability, booking confirmed, room assigned, check-in, check-out, stay history updated from events).
- **Defect found by the browser journey and fixed:** the room picker offered occupied rooms (the database correctly refused the overlap); it now lists only rooms free for the whole stay.
- **Regression (Windows, 2026-11-29):** format, lint, typecheck, build, boundaries, migration lint (21); unit 142 (api 93, shared 27, web 16, control-plane 4, control-plane-web 2); integration api 176/176 and control-plane 5/5.
- **Not yet:** folios and billing (F1, Tier 3); cancellation penalties, guarantees and payments (Tier 3); GitHub CI (no pull request opened); Linux re-run of these changes; the approved module map is unchanged (approved documents are not edited; the B1/B2/B3 drafts in `docs/drafts/` record the implemented scope).

**Checkpoint 5 (2026-11-29):** GitHub CI green on pull request #1 including a new full-stack browser job (16 checks); Linux validation passed; F1 folios (automatic room charges, corrections at most once, close at zero balance) and M5 payments (offline, provider-neutral online with a local test provider, refunds capped under concurrency, F1 postings) implemented with tests; Razorpay adapter evaluated against a local double (externally unverified); internal review added MFA to guest merge, folio adjustments and transfers, and refunds. Integration 189/189. Verification boundaries: PHASE1_CLOSURE_REPORT.md §11.

**Checkpoint 6 (2026-11-30): M9 Reports & Analytics, initial scope, implemented and verified locally** (`apps/api/src/modules/reports`, migration `20261130000100_reports_read_models.sql`; draft record: [docs/drafts/SPEC_M9_REPORTS.md](docs/drafts/SPEC_M9_REPORTS.md)).
- **What it is:** read models filled from B2, F1, M5, O2 and B3 events (five consumers, idempotent per source fact), a versioned KPI catalogue, a property dashboard, five reports (occupancy/ADR/RevPAR, revenue, payments, housekeeping, guests) with CSV download, and saved report definitions (create, run, archive). Access follows the permissions of the data behind each report; a dashboard section the user cannot read is omitted and named. F1 posting events gained two optional fields (`business_date`, `corrected_kind`). Hotel web app: new **Reports** tab.
- **Tests (this machine, Windows, Node 25.8.0 not the required 26.13.1; PostgreSQL 18.7 in a throwaway Docker container):** M9 integration 14 (figures checked against hand-computed values: 3 of 6 rooms = 50.00 %, room revenue 9000.00, ADR 3000.00, RevPAR 1500.00, revenue after a reversal and an allowance 8800.00, payments 3500.00 captured, 500.00 refunded; repeated delivery counted once; limited user sees only what the data permissions allow; tenant isolation; CSV; saved reports with idempotency and version check; read-model row counts); decimal unit tests 5; web component tests 2. **Totals:** API unit 103, integration 208/208 (22 files), web 18; format, lint, typecheck, build, module boundaries (293 modules) and migration lint (26) pass.
- **Not verified:** the real-browser journey (`tools/local/browser-check.mjs`) and the Linux run were not repeated for M9; Node 26 was not available for the boundary tool, so it ran with its version check bypassed (analysis unchanged).
- **Known limits (not hidden):** no historical backfill of read models; room availability uses today's active rooms for past days; no forecast reports, scheduling, `report.generated` event or BI export; revenue is before tax (F6 absent) and cannot yet be reconciled with F5.
- **Remaining modules:** the module map lists 46. Implemented so far: P1–P8, C1/C2 (minimal), B1, B2, B3, F1, M5, O2, M9 (initial) and O1. Not started: C3–C9, B4, B5, O3–O6, M1–M4, M6–M8, F2–F8, A1. Several need decisions that are the founder's to make (module map §7 lists each tier's prerequisites).

**Checkpoint 7 (2026-11-30): O1 Front Desk Operations implemented and verified locally** (`apps/api/src/modules/frontdesk`, migration `20261130000200_front_desk.sql`; spec §7: [docs/drafts/SPEC_O1_FRONT_OFFICE.md](docs/drafts/SPEC_O1_FRONT_OFFICE.md)).
- **What it is:** the front-desk journey over B1, B2, B3, F1, M5 and O2: enriched arrivals / departures / in-house views with attention flags, check-in with a room-ready rule, check-out with a folio-balance rule, room moves (vacated room goes to housekeeping), registration, walk-ins that resume after a failure, and a review list of recorded overrides. Hotel web app: the Front desk tab is replaced by the new panel (the previous read-only view is removed, superseded).
- **Defaults used for open decisions (not permanent policy; documented in the spec):** Q-09 registration records only what was verified and never blocks check-in; Q-10 no shifts, actions attributed to the user; Q-32 a non-zero balance refuses check-out unless a holder of `folio:close` gives a reason (nothing waived, folio stays open); a dirty room refuses check-in unless confirmed with a reason. Every override is recorded and audited.
- **Existing modules touched (additive):** O2 `roomStatuses`, `markVacated`; F1 `balanceFor`; the guest creation schema is exported for reuse; the web API client accepts a fixed Idempotency-Key.
- **Tests (Windows, Node 25.8.0 not the required 26.13.1; PostgreSQL 18.7 in a throwaway container):** O1 integration 15 (composed views and flags, dirty-room refusal and recorded override, stale version, registration, balance refusal, settled check-out and housekeeping follow-up, override needing `folio:close`, room moves and conflicts, walk-in once under replay, walk-in resuming with the same key, limited-permission views, tenant isolation); web: 2 new component tests, 2 mocks updated for the new response shape.
- **Not verified:** the real-browser journey (`tools/local/browser-check.mjs`) was not run against the new front-desk screen; Linux run not repeated.
- **Not implemented:** stay extension and room-type upgrades (B2 forbids them in house), fee or time rules for early or late departure, kiosk, key issuance, regulatory submissions.



**Checkpoint 8 (2026-12-01): validation defects D-1, D-2 and D-3 fixed and verified** ([docs/VALIDATION_FINDINGS_2026-12-01.md](docs/VALIDATION_FINDINGS_2026-12-01.md); module status: [docs/MODULE_TRACKER.md](docs/MODULE_TRACKER.md)).
- **D-1:** folio postings (manual, payment, refund) and the check-out date use the property time zone, not the server's UTC date; M5 stamps an optional `business_date` on its payment events. **D-3:** a payment may not exceed what is owed (F1 charges less M5's own captured and pending amounts), under a per-folio lock; `409 payment.exceeds_balance`. **D-2:** a past arrival needs `reservation:create_backdated` and a reason, and is audited (`reservation.backdated_created`); editing cannot move an arrival into the past.
- **Verified (Windows, Node 25.8.0):** API unit 103, integration 237/237 (24 files), web 22, Control Plane web 2, browser journey 20/20, repeated financial validation 14/14 on a fresh organization, isolation and roles intact. Not re-run: Linux, Node 26.

**Checkpoint 9 (2026-12-01): property setup (B1) is usable from the hotel app.** The Setup screen manages room types, rooms (bulk add, floor, remove and restore), rate plans, nightly rates and stay restrictions (with weekday filters) and shows a 28-night rate calendar; the booking screens pick up new room types and plans at once. Backend additions: optional `weekdays` on rates and restrictions, and `409 inventory.room_in_use` when a room with a current or future stay is removed or retyped.
- **Verified (Windows, Node 25.8.0):** API integration 239/239 (24 files), unit 103, web 32 (10 new), browser journey 22/22 (2 new: a room type, rooms, a plan and a rate are created through the screen and then booked), live API setup checks 15/15 (duplicates, invalid input, stale version, deactivation, restrictions at booking, a role without write permission, another organization). Not done: a per-night sellable-totals screen; Linux and Node 26.

**Checkpoint 10 (2026-12-02): Night Audit engine and property business date (O1, TQ-04 option B) implemented and verified locally** (record: [docs/drafts/SPEC_O1_NIGHT_AUDIT.md](docs/drafts/SPEC_O1_NIGHT_AUDIT.md); migrations `20261201000100`, `20261202000100`).
- **What it is:** business date per property with stored time zone, independent of the calendar and never advanced by the clock; pre-audit findings (severity, records, resolution); durable audit runs (one at a time, failed runs with error, retry without duplicates, recovery of a stalled run); one-transaction close writing an insert-only checksummed snapshot; reconciliation of folio postings against M5; overrides (`frontdesk:night_audit:override`, reason); closed-date posting rules in F1 (`folio:posting:backdate`); new Night audit screen and endpoints (`night-audit`, `/days`, `/runs`, `/days/{date}/snapshot`, `/close`).
- **Verified (Windows, Node 25.8.0 not the required 26.13.1; PostgreSQL 18 in Docker):** API lint and typecheck clean; API unit 110; API integration 272/272 (26 files; 21 new engine tests, 12 existing night-audit tests kept, one of them extended); web 43/43; real-browser journey 25/25 against the running local stack (3 new night-audit checks). Not re-run: Linux, Node 26, CI on GitHub.
- **Defects found and fixed during this work:** the FK from snapshot to run lacked an index (caught by the catalog test); the pre-audit check could not see missing room nights because reading a folio balance posts them (check now reads first).
- **Behaviour change to know:** a close is refused while M5 captures have no folio posting yet (`payment_postings_mismatch`); an authorized override closes anyway and the difference is recorded in the snapshot.
- **Not implemented / limits:** see SPEC_O1_NIGHT_AUDIT.md §6 (no no-show fee, no POS or tax figures, figure-to-commit window detected not prevented, 3 s cache across API instances). TQ-04 is not recorded as a D-number in the decision log (needs authorization).

**Checkpoint 11 (2026-12-02): night audit financial-integrity hardening (uncommitted at the time of writing)** (strategy: [docs/drafts/SPEC_O1_NIGHT_AUDIT.md](docs/drafts/SPEC_O1_NIGHT_AUDIT.md) section 7; migration `20261202000200`).
- **Root causes fixed:** (1) the snapshot was computed outside the closing transaction, so a posting could land between the figures and the close; (2) financial writes validated the business date against a 3-second per-instance cache; (3) M5 day totals depended on clocks; (4) a payment mismatch could be overridden, letting money land on a closed date later.
- **Fix:** a database posting gate (`kernel.posting_gate`: shared advisory lock + authoritative open date + freeze check) on every financial write (folio postings, payment captures, refunds, check-in, check-out); a freeze taken by the audit under an exclusive lock; figures computed under the freeze; a closing transaction that re-verifies the freeze (database clock). M5 stamps `business_date` on payments and refunds inside the gated transaction. Payment and refund mismatches are no longer overridable.
- **Tests added:** `o1-nightaudit-consistency` (8: pending payments, captures refused during the freeze and landing on the new date, failed audit then retry, lapsed freeze, refund mismatch, two API instances with separate caches, concurrent payments and closure), `posting-gate-sites` (3). Two mutation checks confirmed the tests fail if the freeze check or the database date is bypassed.
- **Changed existing tests (not weakened):** the Day 0 override scenario in `o1-nightaudit-engine` now overrides `in_house_without_room` (simulated by lifting a constraint on the throwaway test database) because payment mismatches can no longer be overridden; the browser journey's stay-history step re-opens the profile while the read copy is still being filled.
- **Verified (Windows, Node 25.8.0, PostgreSQL 18 in Docker):** API lint, format and typecheck clean; API unit 113; API integration 279 of 279 (27 files); web 44; shared 27; production builds (API, web); real-browser journey 25 of 25 on the running stack. **Not run:** Linux, Node 26.13.1, GitHub CI (nothing pushed), Amazon RDS.
- **Limits:** see SPEC_O1_NIGHT_AUDIT.md section 7 (writes refused for the seconds a close takes; reservation changes other than check-in and check-out are not gated; a crash leaves the day frozen up to 60 s).

## Current deliverable
**Milestone 1 step 1: engineering monorepo** (implemented 2026-11-27, not committed). The founder's step 1 instruction specified the stack: Node.js 26.13.1, pnpm 12.23.0, Turborepo 2.11.13, TypeScript 6.0.3, NestJS 12.6.2, React 19.3.1, Vite 8.3.8, Kysely 0.29.9, Vitest 5.1.1, dependency-cruiser 18.9.0, at the versions from the tooling validation report. Two dependencies were added because the task needed them: `@nestjs/platform-express` 12.6.2 (HTTP for the health endpoint) and Prettier 3.10.1 (formatting). Whether that instruction also approves the provisional §11 tools for the rest of the project is **not yet recorded** (see Next tasks).
- **Engineering review corrections (2026-11-27):**
  - **Health:** separate liveness (`/health/live`) and readiness (`/health/ready`, 503 when not ready) with minimal bodies. The readiness probe has a hard deadline: a server-side `statement_timeout` (and a pool-wide one), and a probe that misses its deadline destroys its connection instead of returning it to the pool. Readiness results are cached briefly (`HEALTH_CACHE_TTL_MS`, default 2 s), and concurrent requests share one probe.
  - **Database kernel:** `apps/api/src/kernel/database` (module map §7.1, L0). It is no longer a global module, and it exports only the health indicator. Boundary rules stop any other code from importing pg or Kysely, or the kernel's internals, and stop business modules from importing the kernel at all. The future tenant transaction mechanism will be added to the kernel.
  - **Shutdown:** shutdown now ends the pool even when Kysely was never used (Kysely only takes the pool on its first query).
  - **Configuration:** `NODE_ENV` is required; `PORT=0` is accepted only in tests; the configuration is deep-frozen; `start` does not read `.env` (`start:local` does).
  - **Web:** a 5 s timeout on the web health request.
  - **Repository:** LF line endings are enforced by `.gitattributes`. Turborepo's cache now includes the root lint, format, boundary and editor configuration.
  - **CI:** in-progress runs are cancelled only for pull requests, and the pnpm store is cached.
- **Final verification (2026-11-27):** the `X-Powered-By` header is removed, through one app factory shared by the server and the integration tests. The shared-package framework rule was shown to fire on a temporarily installed framework dependency, after which the dependency was removed and the lockfile restored byte-identical.
- **Verified locally on Windows (Node 26.13.1, PostgreSQL 18.4):** frozen-lockfile install; formatting; typed lint; typecheck; build; module-boundary rules (each rule shown to fire on planted violations, which were then removed); 50 unit tests; 6 integration tests (three consecutive passing runs), including cancellation of a slow statement, database failure and recovery, and shutdown closing every connection; Turborepo cache invalidation by each root configuration file; LF checkout from a simulated fresh clone with `core.autocrlf=true`. Both applications were run in development and production modes, and the web health indicator was confirmed in a real browser in the connected and the degraded states.
- **Verified on Linux (Docker container `node:26-bookworm`, PostgreSQL 18.7):** the same suite (install, format, lint, typecheck, build, boundaries and planted violations, 50 unit and 6 integration tests, Turborepo invalidation); production startup, liveness and readiness (database up and down); and a real SIGTERM: the API closes its pool, logs it and leaves no server connections (three runs).
- **Not verified:** the CI workflow has not run on GitHub (pushing was not authorized) and was not checked with a workflow linter. Windows cannot deliver SIGTERM gracefully to another process (`process.kill` terminates it outright), so on Windows only the shutdown path itself was verified, by raising the signal inside the process.

**Approved baseline:** the **tenancy and data conventions specification** ([docs/architecture/TENANCY_AND_DATA_CONVENTIONS.md](docs/architecture/TENANCY_AND_DATA_CONVENTIONS.md)) is **APPROVED as the implementation baseline, revision 2.1**, committed in `0ed3d46`. Its history: the founder conditionally approved the overall architecture of revision 1, subject to technical corrections; revision 2 made them; revision 2.1 added two security-review corrections (the limits of trigger protection against privileged administrators, and one consistent role-membership model). Its revision log maps each correction to rules and tests.
- **Validation:** its SQL (bootstrap, migrations, statements) was executed as written on a temporary local PostgreSQL 18.4 instance, in two bootstrap modes (superuser, and a non-superuser administrator approximating the RDS master user), with 165 of 165 SQL-level checks passing in each. This found and fixed five SQL defects. The exact harness and its run logs are preserved in [docs/architecture/validation/tenancy-2.1-sql-harness/](docs/architecture/validation/tenancy-2.1-sql-harness/README.md). Not yet verified: Amazon RDS behaviour, any protection against privileged administrators (the controls in spec E-46 are required but not built), PostgreSQL 16/17, TypeScript examples, performance, and application-level tests (spec §12).
- It covers: the multi-tenant data model; database architecture; PostgreSQL row-level security (roles, `SET LOCAL` context, fail-closed functions, pool safety, migration-role separation); the trusted request and actor context; data conventions (identifiers, money, time, deletion, versioning and history, classification, retention, erasure and the tombstone format promised by module map §1.1); API conventions; migration conventions; and acceptance tests.
- Its open questions are TQ-01 to TQ-07. None blocks Milestone 1 steps 2–3.
- Its §11 records the six tooling and parameter choices as provisional recommendations; each still needs explicit approval, and the migration runner needs a comparison first.

## Prerequisites, by the work they block
Nothing below blocks **the whole** of Milestone 1. Each item blocks only the work named next to it.

| Prerequisite | Blocks |
|---|---|
| Migration runner decision (Flyway Community pending its licence review and the proposed migration amendment, or a custom runner), recorded with the other tooling decisions in a repository specification | Milestone 1 steps 2–3 (migration framework and data conventions; tenancy and row-level security) |
| Events and outbox specification (including compensation and hold-state events, module map §6.1; envelope trust and system roles relied on by the tenancy specification §9) | Milestone 1 step 4 (audit store, outbox, relay, inbox) |
| Security and audit specification. Includes: audit payload rules (module map §1.1); the system security log's fields, aggregation, access and retention (§7.2); P5 download rules; database login authentication; field-level encryption. Retention needs legal input (U-013, U-020) | Milestone 1 step 4 (security log and audit writers); P5 (Tier 1) |
| Control Plane–cell contract specification (provisioning API, machine-identity trust, template publication, support grants; organizations across cells, TQ-05) | Milestone 1 step 7 (Control Plane provisioning) |
| Control Plane audit contract (Q-20) | The C1 and C2 administrative workflows only |
| Identity provider decision (Cognito evaluation) | P2's identity-provider integration only (Milestone 1 step 6). The permission engine can be built behind an interface first |
| Finance separation-of-duties rules (Q-15) | Finance approval workflows (Tier 3 onward), not Tier 0 |
| Connector scope implementation (Q-16) | P4 (Tier 1), not Tier 0 |

## Next tasks (each needs explicit authorization)
1. Founder review of Milestone 1 step 1; then commit and push it, and confirm the CI workflow passes on GitHub.
2. Record the tooling decisions in a repository specification: whether the step 1 stack (Kysely, pnpm, Turborepo, Vitest, TypeScript 6.0.3, Node.js 26 LTS) is approved project-wide; the migration runner; financial validation of `numeric(38, 4)`; TQ-01 to TQ-07 as they become relevant.
3. Write the remaining pre-coding specifications:
   - events and the outbox;
   - security and audit;
   - Control Plane–cell contract (including the Control Plane audit contract, Q-20).
4. Founder review and approval of those specifications.
5. Milestone 1 steps 2–8, local and CI only, each started once its own prerequisite above is met.
6. Cognito verification, then a founder decision on the identity provider.
7. In parallel, commercial work: customer discovery to inform U-012, U-021, U-022, and the OTA and gateway choices.
