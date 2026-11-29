# HOS Phase 1 closure report: Platform Foundation (P1–P8)

**Date:** 2026-11-27
**Starting checkpoint:** `1b10743`
**State:** all changes are in the working tree, uncommitted, awaiting review. Nothing was committed, pushed, deployed or provisioned. No AWS resource was created or called.

**Overall status:** the eight closure items (A–H) are implemented.
- Items A–D are **verified locally**.
- Items E–H are verified **only against local test doubles**, and their AWS behaviour is **externally unverified**.

**Phase 1 is not production-ready.** The external gates in §3 remain open, and local tests are not evidence of production readiness.

## 1. Status per item

| Item | Status | Where | Evidence |
|---|---|---|---|
| **A. MFA for privileged roles** | Implemented and verified locally. The identity-provider side is **externally unverified**. | `modules/iam/public/mfa-policy.ts` (central policy and privileged permission list), `public/authorizer.ts` (`privilegedAssuranceFailure`, `requirePermission`), `credential-verifier.ts` (MFA only from configured issuer `amr`/`acr` values), `platform/http/request-pipeline.interceptor.ts`, `platform/worker/workflow-runner.ts`, migration `20261128000200` | `test/unit/mfa-policy.test.ts` (4), `test/integration/mfa-enforcement.integration.test.ts` (9) |
| **B. Access-request fulfilment and secure export** | Implemented and verified locally, with the local encrypted storage. | `modules/security/security.service.ts` (review, fulfil, download, expire), `public/contracts.ts` (exporter contract, `compliance:data_request:approve`), `iam.service.ts` (`exportUserPage`), `worker-runtime.ts` (`runDataExports`, `runDataExportExpiry`), `controllers/security.controller.ts`, migration `20261128000400` | `test/integration/data-request-export.integration.test.ts` (10) |
| **C. Cross-instance invalidation** | Implemented and verified locally, with two independent instances. | `kernel/cache/invalidation.ts`, migration `20261128000100`, bootstrap `cluster/0003` and `database/0003`, `authorization.service.ts`, `configuration.service.ts`, `platform-services.ts` | `test/integration/multi-instance-invalidation.integration.test.ts` (5) |
| **D. Security-log operations interface** | Implemented and verified locally. The grant contract is **provisional**. | `kernel/audit/security-event-writer.ts` (durable full-fidelity rules, recorded reads), `kernel/audit/security-log-reader.ts`, `controllers/security-log.controller.ts`, interceptor `securityOps` gate, migration `20261128000300` | `test/integration/security-log-ops.integration.test.ts` (10), config unit tests (2) |
| **E. S3 + KMS document storage** | Implemented but **externally unverified**. | `modules/documents/s3-document-storage.ts` | `test/unit/aws-s3-document-storage.test.ts` (6, S3 test double) |
| **F. SQS adapter** | Implemented but **externally unverified**. | `kernel/queue/sqs-queue.ts`, `queue.ts` (`SendOptions`), `outbox-relay.ts` (replay deduplication ID) | `test/unit/aws-sqs-queue.test.ts` (5), `test/integration/sqs-outbox.integration.test.ts` (2: real relay, consumers, inbox and database over the SQS double) |
| **G. Secrets Manager** | Implemented but **externally unverified**. | `modules/integration/aws-secret-store.ts` | `test/unit/aws-secret-store.test.ts` (6) |
| **H. CloudWatch log export and OTLP tracing** | Implemented but **externally unverified**. | `kernel/observability/cloudwatch-log-sink.ts`, `otlp-trace-exporter.ts`, `request.middleware.ts` (server spans) | `test/unit/observability-export.test.ts` (7) |

### Item details

**A. MFA for privileged roles**
- **One central policy.** The ten privileged permissions (identity and role management, connector configuration and activation, data-request processing and approval, `audit:read`, organization configuration, workflow definitions, dead-letter replay) require verified MFA.
- **Freshness.** The authentication time must be within `IAM_MFA_MAX_AGE_SECONDS` (default 12 h).
- **Only verified claims count.** MFA is credited only when the token is signature-verified and the issuer's own configured `amr` or `acr` values are present. An issuer with no `mfa` entry can never satisfy the policy. Client headers are ignored.
- **API routes.** A denial returns 403 `iam.mfa_required`. The audit denial records the reason (`mfa_missing` or `mfa_stale`), and the denials metric is labelled with it.
- **Background work.**
  - Workflow instances and scheduled tasks store the initiator's MFA state.
  - The runner applies the policy to each action's **declared** permission.
  - Machine identities (consumers, retention, provisioning) are exempt, because they are not people.
  - Writing the tests exposed a gap: the runner previously relied on the action body calling `requirePermission`. It now applies the policy itself.
- **Provider dependency (unverified).** MFA becomes effective only when the identity provider issues `amr`/`acr` and `auth_time`, and those values are configured per issuer. The identity provider is not chosen yet (D-021, Cognito under evaluation). Until it is, real-world MFA is **not active**: tests use locally signed tokens.

**B. Access-request fulfilment and secure export**
- **Lifecycle:** `received → approved | rejected → processing → completed | failed`.
- **Review** needs `compliance:data_request:approve` (privileged, so MFA is required). The request must be in `received`, and `If-Match` is required.
- **Fulfilment** is a worker job run under the `compliance.data_export` machine identity:
  - It claims the request with a lease, and its attempts are bounded.
  - It reads every required module through its exporter, page by page, in short transactions.
  - The export has a size cap (`DATA_EXPORT_MAX_BYTES`, failing with `export_too_large`) and a page cap per module.
  - A required module with no exporter makes the request **fail** (`exporter_missing`). It is never marked completed.
- **Storage and completion:** the export is stored encrypted, bound to the organization. It becomes `completed` only in the same transaction that records its size, SHA-256 and expiry. A lost lease or a failed transaction deletes the stored content.
- **Download** needs `compliance:data_request:process` (privileged, so MFA is required). Each download is audited, the content's integrity is checked, and responses are sent with `no-store`. An expired export returns 409.
- **Expiry:** the worker purges expired content and audits the purge.
- **Data minimization:** the P2 exporter returns only the subject's user record, role assignments and recorded versions. It never includes other people's identifiers, invitation digests or correlation IDs.
- **Not implemented:** an exporter for modules beyond P2. P2 is the only participant today. Each future participant must add an exporter, or its access requests fail.

**C. Cross-instance invalidation**
- **Durable feed.** IAM, configuration and tenancy writes insert rows into `eventing.cache_invalidation` in the same transaction as the change.
- **Listener.** Each instance listens through `LISTEN`/`NOTIFY` and polls with an overlap window. It is safe under duplicate, delayed and out-of-order delivery: it deduplicates by sequence and re-reads an overlap window.
- **Bounded fallback.** If the feed is stale beyond `INVALIDATION_STALE_AFTER_MS`, or not configured, the caches are bypassed. They are cleared on recovery.
- **Reader role.** The narrow `hos_invalidation_reader` role sees no tenant data.
- **Test.** Two separately constructed NestJS applications share the database. A revocation on instance A is enforced on instance B, whose caches last 5 minutes, within about one second. The test also covers duplicate rows and a broken feed.

**D. Security-log operations interface**
- **Routes:** `/v1/security-log/events`, `/verification` and `/fidelity-rules`.
- **Access:**
  - A dedicated issuer (`HOS_SECURITY_OPS_ISSUER`) that must differ from every tenant and provisioning issuer. Its tokens fail on tenant routes, and tenant tokens fail here.
  - Each route needs its scope (`security_log:read` or `security_log:fidelity`).
  - The grant lifetime (`exp − iat`) is capped at `SECURITY_OPS_MAX_GRANT_SECONDS`.
  - Fresh verified MFA is mandatory.
  - Every denial is logged with the verified actor.
- **Reads:**
  - **Pagination:** keyset by sequence, at most 500 per page; filters by outcome, reason and time.
  - **Redaction:** source addresses are masked to /24 or /48, and client correlation values are withheld, unless the caller holds `security_log:read_unredacted`.
  - **Recording:** every read is recorded as `log_access` **before** data is returned. If that record cannot be written, the read is refused (503).
- **Full-fidelity mode** is now durable and shared by all writer instances, in `audit.security_fidelity_rule`. A rule can be disabled once and never re-enabled, which a trigger enforces. A rule lasts at most 24 h. A rule and its hash-chained `mode_change` record commit together. A rule enabled on instance A applies on instance B within the refresh interval (tested).
- **Immutability:** `hos_seclog_reader` is SELECT-only. Tests show that it cannot update, delete or insert, and cannot read tenant data. The writer still cannot read the log.
- **Provisional:** the grant format belongs to the Control Plane–cell contract specification (CX-16), which is not written. The issuer, scopes and lifetime check implemented here must be confirmed by it.

**E. S3 + KMS document storage**
- **Encryption:** SSE-KMS with an encryption context per tenant, and a Bucket Key.
- **Isolation:** object keys are prefixed by tenant and rebuilt from the verified context.
- **Writes:** append-only with no overwrite (`If-None-Match: *`) and SHA-256 checksums.
- **Reads** refuse objects that are not KMS-encrypted.
- **Deletes** remove every version and delete marker.
- **Reliability:** retries and timeouts. Content, keys and signed URLs are never logged.
- **Test double findings:** the doubles found a real defect. The SDK's request timeout did not fire without `throwOnRequestTimeout`, and this is fixed for all four AWS clients.

**F. SQS adapter**
- **Ordering:** FIFO, with `MessageGroupId` set to the event's ordering key.
- **Deduplication:** the deduplication ID is SHA-256 of the queue name and the event ID. Dead-letter replays get a distinct ID.
- **Relay ordering:** the relay sends with the outbox rows locked and marks them published after the send, so delivery is at least once and never lost.
- **Consumers:** idempotent through the existing inbox. A duplicate delivered beyond SQS's deduplication window is absorbed (tested end to end).
- **Retries and dead letters:**
  - visibility timeout, `ChangeMessageVisibility` for backoff, and `ApproximateReceiveCount` driving the application's audited dead-letter path;
  - an SQS dead-letter queue is a documented backstop;
  - oversize messages are refused.

**G. Secrets Manager**
- **Isolation:** secret names are bound to the tenant.
- **Rotation:** compatible, because reads use `AWSCURRENT`.
- **Plaintext:** never cached or persisted.
- **Failures:** typed errors for a missing secret, denied access or KMS denial, and outages or throttling (which become 503).
- **Tested:** idempotent create tokens, a recovery window on delete, and that errors contain no values.

**H. CloudWatch log export and OTLP tracing**
- **CloudWatch log sink:**
  - non-blocking, with a bounded buffer that drops and counts lines beyond it; stdout still receives every line;
  - batches within the API limits, retries in order with backoff, creates the stream on first use, and flushes on shutdown with a deadline.
- **OTLP/HTTP JSON span exporter:**
  - it records one server span per request, using the propagated trace context;
  - span names use the route template only, and attributes are redacted;
  - its queue is bounded; it retries 429 and 5xx responses and flushes on shutdown;
  - no dependency was added.
- **Not instrumented:** database and outbound HTTP spans.

## 2. Database and API changes

**Migrations** (forward-only; no down migrations):

| Migration | Change |
|---|---|
| `20261128000100_cache_invalidation_feed.sql` | The invalidation feed, its reader policy, the NOTIFY trigger, and relay purge rights |
| `20261128000200_workflow_initiator_assurance.sql` | `wf_instance.initiated_with_mfa` and `wf_scheduled_task.owner_with_mfa` |
| `20261128000300_security_log_operations.sql` | The `log_access` outcome; `audit.security_fidelity_rule` with its guard trigger; reader grants |
| `20261128000400_access_request_fulfilment.sql` | Request states `approved` and `failed`; review, lease and export columns with consistency checks; due-work indexes; relay column grants |

**Bootstrap revisions:**
- `cluster/0003_reader_roles.sql`: the `hos_invalidation_reader` and `hos_seclog_reader` login roles.
- `database/0003_reader_role_connect.sql`: CONNECT on the database for both roles.

**API additions:**
- `POST /v1/organizations/:org/data-requests/:id/approve`
- `POST /v1/organizations/:org/data-requests/:id/reject`
- `GET /v1/organizations/:org/data-requests/:id/export`
- `GET /v1/security-log/events`
- `GET /v1/security-log/verification`
- `GET /v1/security-log/fidelity-rules`
- `POST /v1/security-log/fidelity-rules`
- `POST /v1/security-log/fidelity-rules/:id/disable`
- **Data-request view:** `reviewed_at`, `failure_code` and `export` fields are added. The storage key is never exposed.

**New permission:** `compliance:data_request:approve`.
- New organizations' administrator role receives it automatically.
- **Existing organizations do not.** An administrator must add it to a role.

**Dependencies added:**
- `@aws-sdk/client-s3`, `@aws-sdk/client-sqs`, `@aws-sdk/client-secrets-manager` and `@aws-sdk/client-cloudwatch-logs`, all at 3.1178.0, pinned, Apache-2.0.
- **Justification:** the mandate requires the AWS SDK. These are the official clients, one per service used. No KMS client is needed, because S3 performs SSE-KMS.
- No other dependency was added. OTLP export is hand-serialized.

**Configuration:** every new variable is documented in `apps/api/.env.example`. The AWS settings, IAM policies and resource requirements are in [apps/api/AWS_ADAPTERS.md](apps/api/AWS_ADAPTERS.md).

## 3. External gates: NOT complete, and not marked complete

| Gate | Status |
|---|---|
| Amazon RDS behaviour (bootstrap as the RDS master user, roles, RLS, `LISTEN`/`NOTIFY` through RDS Proxy if used) | Not verified. All database tests ran on local PostgreSQL 18; this is **not** RDS validation. |
| CloudTrail (E-46 item 3) | Not implemented. It needs AWS resources (D-025). |
| Break-glass access (E-46 item 1) | Not implemented. Specified in `docs/drafts/E-46_PRIVILEGED_ACCESS_CONTROLS.md` (awaiting approval). |
| Remaining E-46 items (1–3, including log export to an independent account) | Not implemented. CloudWatch export (item H) is a building block only. |
| Real AWS testing (S3, KMS, SQS, Secrets Manager, CloudWatch, IAM policies) | Not done. Only test doubles were used; no resources were created. |
| Identity provider issuing MFA claims (D-021) | Open decision. MFA enforcement is inert in practice until it is made. Cognito evaluated from documentation (draft, 2026-11-29); end-to-end test needs a user pool. |
| Control Plane–cell contract (security-operations grant format, CX-16) | Drafted 2026-11-29 (`docs/drafts/CX-16_CONTROL_PLANE_CELL_CONTRACT.md`), awaiting approval. Item D's grant contract stays provisional until then. |
| Independent security review | Not done. Package prepared (`docs/drafts/SECURITY_REVIEW_PACKAGE.md`). |
| CI on GitHub for this change | Not run: nothing was pushed. The checkpoint `1b10743` CI result was reported by the founder. Reading it through the stored git credential was declined, so it was not independently checked. |

## 4. Tests executed (actual results)

**Windows** (Node 26.13.1, local throwaway PostgreSQL 18 cluster):

| Check | Result |
|---|---|
| Prettier format check | Pass |
| ESLint (typed) | 0 problems |
| TypeScript typecheck | Pass |
| `nest build` | Pass |
| dependency-cruiser | No violations (202 modules) |
| Migration lint | 18 migrations pass |
| Unit tests | **77/77** |
| Integration tests | **141/141** (15 files), on a freshly bootstrapped and migrated database |

**Linux** (Docker `node:26-bookworm` with PostgreSQL 18.7): the same suite passes, **77/77** unit and **141/141** integration, plus a process-level smoke test (§8).

During this work, the tests found and led to fixes for three defects:
- the workflow MFA gap (item A);
- SDK request timeouts that never fired (item E);
- the secret store hiding its own typed errors (item G).

## 5. Risks and known limitations

- **MFA is inert until an identity provider issues `amr`/`acr` and `auth_time`.** Misconfiguring an issuer's `mfa` values could over-credit MFA, so they must be reviewed per issuer.
- **Invalidation feed:** the bounded fallback bypasses caches while the feed is stale (correct, but more database load). Feed rows are purged after twice the overlap window. `NOTIFY` across RDS Proxy is untested.
- **Access exports are held in memory** up to `DATA_EXPORT_MAX_BYTES`, because the storage interface is buffer-based. Larger exports fail explicitly. Streaming multipart upload would need an interface change.
- **Export defaults are not legal values.** The 72-hour export lifetime and 50 MB cap are configurable defaults, pending legal input (U-013).
- **Relay transaction length:** with SQS, the outbox relay holds its database transaction open across SQS calls, bounded by the batch size and SDK timeouts.
- **Single document key:** the separate KMS key for sensitive document classes is not implemented.
- **Logs and traces may be lost under pressure:** log lines beyond the CloudWatch buffer are dropped (stdout still has them), and spans beyond the trace queue are dropped. Both are counted, but not yet exposed as metrics.
- **Fidelity-rule latency:** a new rule applies on other instances only after their refresh interval (`SECLOG_FIDELITY_REFRESH_MS`, default 2 s).

## 6. Reproduction

```powershell
# Windows. A throwaway PostgreSQL 18 cluster whose administrator is reachable without a password.
pnpm install --frozen-lockfile
pnpm format:check; pnpm lint; pnpm typecheck; pnpm build; pnpm depcruise
pnpm --filter @hos/api db:lint
pnpm test
$env:HOS_TEST_ADMIN_URL = 'postgres://<admin>@127.0.0.1:<port>/postgres'; pnpm test:integration
```

```bash
# Linux in Docker (throwaway containers, nothing published)
docker network create hos-fv-net
docker run -d --name hos-fv-pg --network hos-fv-net -e POSTGRES_USER=hos_ci -e POSTGRES_DB=hos_ci \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:18
docker run --rm --network hos-fv-net -v "$PWD:/src:ro" -v "$PWD/.fv-out:/out" node:26-bookworm bash -c '
  cp -r /src /work && cd /work && npm i -g pnpm@12.23.0 && pnpm install --frozen-lockfile &&
  pnpm format:check && pnpm lint && pnpm typecheck && pnpm build && pnpm depcruise && pnpm test &&
  HOS_TEST_ADMIN_URL=postgres://hos_ci@hos-fv-pg:5432/hos_ci pnpm test:integration'
```

## 7. Documentation updated

- `CURRENT_STATE.md`: Phase 1 closure state.
- This report.
- `apps/api/AWS_ADAPTERS.md`: new.
- `apps/api/.env.example`.

The approved documents (`docs/`, the blueprint image with SHA-256 `7413B01A…`, `PROJECT_RULES.md` and `CLAUDE.md`) are unchanged. No D-026 or later decision was recorded. Phase 2 was not started.

## 8. Linux validation result

Run in Docker on 2026-11-27: Linux 6.6 (WSL2 kernel), x86_64, node 26.13.1, PostgreSQL 18.7. The throwaway containers were removed afterwards.

| Step | Result |
|---|---|
| Frozen-lockfile install | Pass |
| Format, lint, typecheck, build, dependency rules, migration lint | Pass |
| Unit tests | api 77/77, shared 14/14, web 13/13 |
| Integration tests | api **141/141** |
| CLI bootstrap, then migrate | 18 migrations applied |
| API process in production mode | Liveness 200; readiness 200 (database up); unauthenticated tenant route 401, recorded in the security log; operations metrics served |
| Worker process | Alive after 3 s |
| SIGTERM | API exit 143, the same as the pre-closure baseline; worker exit 0 |
| Database connections left open | 0 |

## 9. Final validation (2026-11-29)

Changes since §4: service-identity (machine realm) end-to-end test; export-loss metrics (CloudWatch log and OTLP trace counters on the metrics endpoint); future `auth_time` no longer counts as fresh MFA in the cell and the Control Plane (found in an internal review; low severity; regression tests in `test/unit/mfa-policy.test.ts` and `apps/control-plane/test/control-plane.integration.test.ts`).

| Check | Windows (PostgreSQL 18.4) | Linux (Docker, PostgreSQL 18.7) |
|---|---|---|
| Format, lint, typecheck, build, dependency rules (229 modules), migration lint (18) | Pass | Pass |
| Unit | api 78/78, shared 14/14, web 14/14, control-plane-web 2/2 | Same |
| Integration | api 142/142, control-plane 5/5 | Same |

Linux ran in throwaway containers (`hos-p1v-*`), removed afterwards. Not run: the Linux process-level smoke test of §8 (unchanged since), GitHub CI (nothing pushed). The §3 gates remain open; Phase 1 is **not** declared complete.

## 10. Closure preparation (2026-11-29)

- **Code:** provider-neutral claim checks in the credential verifier (`audienceClaim`, `requiredClaims`), with 12 unit tests; found while evaluating Cognito (its access tokens carry `client_id`, not `aud`).
- **Drafts awaiting approval** (`docs/drafts/`): Cognito evaluation, CX-16, Q-20, E-46 specification, AWS validation plan with draft IAM policies, security review package.
- **Validation after these changes, Windows and Linux (Docker, throwaway containers), identical:** format, lint, typecheck, build, dependency rules, migration lint pass; unit api 90/90, shared 14/14, web 14/14, control-plane-web 2/2; integration api 142/142, control-plane 5/5.
- The §3 gates remain open. Phase 1 is **not** declared complete.

## 11. Release verification and boundaries (2026-11-29)

**GitHub CI on pull request #1 (branch `phase1-closure`):** run 46261916854 (`3daad7d`), run 46262615332 (`546a321`) and run 46263438465 (`a19c525`) all succeeded. The last includes the new job "End-to-end (full stack, browser)": disposable PostgreSQL, identity service, cell API and worker, Control Plane, both web apps, and 16 browser checks. Every step of both jobs passed.
**Linux (Docker, throwaway containers):** format, lint, typecheck, build, boundaries, migration lint; unit 142; integration 176 (api) and 5 (Control Plane), on the code before F1; the full-stack browser job 16/16 in a clean Linux container with Chromium. F1 onward is covered by GitHub CI (Linux).

| Category | Items |
|---|---|
| **Verified and complete (local, Linux, GitHub CI)** | P1–P8 platform foundation and closure items A–D; Control Plane provisioning (minimal, contract draft); PKCE sign-in with the development provider; B1 inventory and holds; B3 guest profiles; B2 reservations; hotel workspace; F1 folios; M5 payments with offline methods and the local test provider; 189 integration and 98 API unit tests; full-stack browser journey |
| **Implemented, externally unverified** | S3+KMS, SQS FIFO, Secrets Manager, CloudWatch and OTLP adapters (local doubles only); Cognito configuration preset and claim checks (no user pool tested); Razorpay adapter (local HTTP double only); OpenTofu definitions (`tofu validate` only, never applied) |
| **Not implemented** | E-46 items 1–3 (break-glass, protected database logs, CloudTrail); production infrastructure and deployment pipeline; P4 webhook intake for payment providers; settlement reconciliation; taxes (F6), invoices (F2); housekeeping (O2, next) |
| **Production blockers** | Founder approvals: identity provider record (D-021), AWS validation spend (D-025), launch payment gateway (U-008), specification drafts and their business-rule defaults; AWS validation of RDS and the adapters; real MFA with the chosen provider; independent security review; merge of pull request #1 after review |

Phase 1 is **not** declared complete: the production blockers above remain.
