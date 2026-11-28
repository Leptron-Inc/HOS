# Independent security review package: HOS Phase 1 (Platform Foundation P1–P8)

**Status:** prepared 2026-11-29 for an external reviewer. **No independent review has been done.** One internal review (2026-11-29) found one low-severity issue, now fixed (§5).
**Repository:** `Leptron-Inc/HOS`, base `1b10743` plus the uncommitted working tree described in [CURRENT_STATE.md](../../CURRENT_STATE.md).

## 1. What to review

| Area | Code | Design source |
|---|---|---|
| Tenant isolation (RLS, roles, tenant transaction) | `apps/api/db/bootstrap`, `apps/api/db/migrations`, `apps/api/src/kernel/database` | Tenancy spec rev. 2.1 (approved) |
| Request pipeline: authentication, realm, tenant, authorization, MFA | `apps/api/src/platform/http/request-pipeline.interceptor.ts`, `modules/iam` | CX-04 to CX-09, closure item A |
| Audit and security log (hash chains, redaction, recorded reads) | `apps/api/src/kernel/audit`, `controllers/security-log.controller.ts` | Map §1.1, §7.2 |
| Provisioning trust (Control Plane → cell) | `request-pipeline.interceptor.ts` (`provisioning`), `apps/control-plane` | [CX-16 draft](CX-16_CONTROL_PLANE_CELL_CONTRACT.md) |
| Secrets, documents, webhooks, outbound calls | `modules/integration`, `modules/documents`, `controllers/webhook.controller.ts` | Map P4, P5 |
| AWS adapters (S3/KMS, SQS, Secrets Manager, CloudWatch) | see [AWS_ADAPTERS.md](../../apps/api/AWS_ADAPTERS.md) | Closure items E–H |
| Control Plane operator access and audit | `apps/control-plane/src/http/operator-auth.guard.ts`, `infrastructure/database.ts` | [Q-20 draft](Q-20_CONTROL_PLANE_AUDIT_CONTRACT.md) |

## 2. Architecture in brief

Modular monolith per cell (D-014), PostgreSQL with one shared database per cell and forced row-level security (D-017), a separate Control Plane with its own database (D-020), outbox with at-least-once delivery and an inbox (D-018), four identity realms (D-021). Runtime database roles have no `BYPASSRLS`, no table ownership and no `UPDATE`/`DELETE` on append-only tables. Tenant context is set with `set_config` as the first statement of each tenant transaction and is fail-closed.

## 3. Threat model (summary)

| Threat | Main controls | Evidence |
|---|---|---|
| Cross-tenant read or write | Forced RLS on every tenant table; context from verified route and grants only; body tenant IDs refused; same 404 for unknown and unauthorized | Isolation tests (P1, H-CTX, H-PROP, H-FK) |
| Forged identity or context | Signature, issuer, audience (`aud` or `client_id`), required claims, realm binding, session revocation; token roles and tenant claims ignored | `http-p1-p2`, `credential-verifier-claims` tests |
| Privilege misuse | Permission registry, scoped assignments, MFA for ten privileged permissions with freshness and no future `auth_time` | `mfa-enforcement` (9), `mfa-policy` unit tests |
| Machine identity abuse | Separate issuer per role; provisioning identity limited to provisioning routes; service identities limited to their roles and realm | H-PROV tests; service-identity test |
| Tampering with history and audit | Append-only privileges, history guard, hash chains, integrity monitor (E-46 items 4–5) | P7 tests; monitor tests |
| Privileged database administrator | **Not prevented in-database** (E-44); detection depends on E-46 items 1–3 (not built) | [E-46 draft](E-46_PRIVILEGED_ACCESS_CONTROLS.md) |
| Secret leakage | Credential references only; encrypted local store or Secrets Manager; redacting logger; invitation tokens returned once | P4 tests; E-26 test |
| Webhook forgery and replay | Lookup function, signature verified first, deduplication | P4 tests |
| Denial of service | Rate limiting, body size limits, statement timeouts, bounded queues and exports | P7 and P6 tests |

## 4. Test evidence (2026-11-29)

Windows and Linux (Docker, PostgreSQL 18.7), identical results: format, lint, typecheck, build, module boundaries (229 modules), migration lint (18); unit tests api 90, shared 14, web 14, control-plane-web 2; integration tests api 142 and control-plane 5. See [PHASE1_CLOSURE_REPORT.md](../../PHASE1_CLOSURE_REPORT.md) §4, §8, §9. (The api unit count of 90 includes the 12 claim-check tests added 2026-11-29; Linux last ran with 78 before them.)

## 5. Findings so far

| ID | Severity | Finding | Status |
|---|---|---|---|
| INT-01 | Low | An `auth_time` in the future counted as fresh MFA (cell and Control Plane) | Fixed, regression tests |
| INT-02 | Medium (design) | With an OAuth provider whose access tokens carry `client_id` instead of `aud` (Cognito), configuring the client ID as the audience would have accepted ID tokens | Fixed: `audienceClaim`, `requiredClaims` (`token_use`) |

## 6. Known limitations the reviewer should weigh

1. MFA is inert until an identity provider issues `amr`/`acr`/`auth_time` (D-021).
2. Web apps keep the access token in `sessionStorage` (development sign-in only); production sign-in is not built.
3. No protection against privileged database administrators beyond detection items 4–5; items 1–3 need AWS.
4. AWS adapters tested only against local doubles; no RDS validation.
5. Access exports are held in memory up to the configured cap.
6. The Control Plane audit chain head is not exported outside the database (Q-20 L-1).
7. The development identity issuer (`tools/dev-identity`) must never be deployed; it refuses `NODE_ENV=production` and listens on loopback only.

## 7. What the reviewer needs

- Read access to the repository at the commit under review, and this package.
- Ability to run the suite locally (PostgreSQL 18, Node 26.13.1; reproduction in the closure report §6).
- Scope agreement: code and design review of P1–P8 and the Control Plane–cell trust boundary; optional penetration test of a local or disposable deployment (no production exists).
- Deliverable: findings with severity (critical, high, medium, low), affected files, reproduction, and recommended fixes. Phase 1 closure requires no open critical or high finding.
