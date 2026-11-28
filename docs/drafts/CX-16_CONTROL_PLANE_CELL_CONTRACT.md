# CX-16: Control Plane–cell communication and security-operations grant contract

**Status:** DRAFT, awaiting founder approval. Until approved, the formats below are provisional (CURRENT_STATE.md "pending").
**Date:** 2026-11-29. **Contract version:** `cx16.v1`.
**Derived from:** D-012, D-020 (Control Plane allowlist), D-021 (realms), module map §1.2 and §7.2, tenancy specification CX-04 and CX-15, and the code that implements them today:
- cell: `apps/api/src/platform/http/request-pipeline.interceptor.ts` (`provisioning`, `securityOps`), `controllers/tenancy.controller.ts`, `controllers/configuration.controller.ts`, `controllers/security-log.controller.ts`, `config/app-config.ts`;
- Control Plane: `apps/control-plane/src/infrastructure/cell-client.ts`, `domain/registry.service.ts`.

No requirement here goes beyond what that code and those decisions already establish. Items the sources leave open are listed in §8.

## 1. Parties and trust

| Direction | Purpose | Credential | Trusted by |
|---|---|---|---|
| Control Plane → cell | Provisioning (organizations, properties, configuration snapshots) | Short-lived JWT signed by the **Control Plane provisioning key**; realm `machine` | The cell: `HOS_IDENTITY_ISSUERS` entry (realm `machine`) plus `HOS_PROVISIONING_ISSUER` and `HOS_PROVISIONING_SUBJECT` |
| Leptron security operations → cell | Security-log reads and full-fidelity rules (map §7.2) | JWT from the **security-operations issuer**, with scopes and verified MFA | The cell: `HOS_SECURITY_OPS_ISSUER` only |
| Cell → Control Plane | None today. Aggregated health (P6 → C5) is not implemented | — | — |

**Rules:**
- T-1. The provisioning issuer, the security-operations issuer and every tenant issuer are distinct; the cell refuses a configuration where they overlap.
- T-2. Configured JWKS contain public keys only; private keys stay with the issuer. The cell refuses keys containing `d` or `k`.
- T-3. A provisioning credential is accepted **only** on `/v1/provisioning/...` routes; on any other route it is denied (`provisioning_scope_only`, recorded). Any other identity is denied the provisioning routes.
- T-4. A security-operations credential authenticates **only** on `/v1/security-log/...`; no tenant route trusts its issuer.
- T-5. Leptron employees never act in a cell as tenant users (map §1.2). The Control Plane writes only through §2.

## 2. Provisioning API (cell side)

All requests: `PUT`, JSON, `Authorization: Bearer <provisioning token>`, `X-Correlation-Id: <uuid>` (recorded in the cell's audit as the client correlation, so both planes' records can be joined). Bodies are strict: unknown fields → 400 `validation_failed`. IDs are Control Plane-generated UUIDs; the same command repeated is idempotent (D-020).

| Route | Body | Success |
|---|---|---|
| `/v1/provisioning/organizations/{organizationId}` | `{"display_name": string ≤200, "first_administrator": {"display_name": string ≤200}}` | 201 created / 200 unchanged: `{"organization": {...}, "first_administrator_invitation": {"token", "expires_at"} \| null}`. The invitation token is returned **once** (on creation) and never stored for replay |
| `/v1/provisioning/organizations/{organizationId}/properties/{propertyId}` | `{"display_name": string ≤200, "status": "active" \| "inactive" (default active)}` | 201 / 200 with the property |
| `/v1/provisioning/organizations/{organizationId}/properties/{propertyId}/configuration-snapshot` | `{"template_code": ^[a-z][a-z0-9_.-]{0,63}$, "template_version": int ≥1, "values": {key: value}, "locked_keys": [key] ≤200}` | 200; values are validated by the cell's P8 setting registry; only template-level settings are accepted |

**Token (Control Plane → cell), as issued by `CellClient`:**

| Field | Value |
|---|---|
| Header | `alg: ES256`, `kid`, `typ: JWT` |
| `iss` | The Control Plane provisioning issuer (for example `urn:hos:control-plane:<env>`) |
| `sub` | The provisioning subject (`control-plane-provisioning`) |
| `aud` | The target cell's audience; one audience per cell |
| `iat`, `exp` | Lifetime 2 minutes |
| `jti` | Random UUID |

## 3. Security-operations grant (cell side)

| Element | Contract |
|---|---|
| Issuer | `HOS_SECURITY_OPS_ISSUER`: `issuer`, `audience`, `jwksUrl` (https) or inline public JWKS, **mandatory** `mfa` (`amr` and/or `acr` values); optional `audienceClaim`, `requiredClaims` |
| Scopes (`scope` string or `scp` list) | `security_log:read` (events, verification), `security_log:fidelity` (full-fidelity rules), `security_log:read_unredacted` (unredacted fields) |
| Lifetime | `exp − iat` ≤ `SECURITY_OPS_MAX_GRANT_SECONDS` (default 3,600; allowed 60–14,400); longer → 403 `grant_lifetime_exceeded` |
| MFA | Verified `amr`/`acr`, `auth_time` within `IAM_MFA_MAX_AGE_SECONDS` and not in the future → otherwise 403 `iam.mfa_required` |
| Recording | Every denial is a security-log record; every successful read is recorded **before** data is returned; if that record can't be written, the read is refused |
| Disabled | No issuer or no reader database configured → 404 `security_ops_disabled` (recorded) |

## 4. Validation and failure handling

| Case | Cell answer | Control Plane behaviour |
|---|---|---|
| Missing, malformed, expired, wrong-audience or unknown-issuer token | 401, recorded | `cell.unauthenticated`; request marked failed |
| Valid token, wrong identity for the route | 404, recorded (`provisioning_scope_only`) | `cell.not_found` |
| Invalid body or value | 400 `validation_failed` | `cell.validation_failed`; configuration marked out of sync; retry after correction |
| Version or state conflict | 409 | `cell.<code>` |
| Rate limited | 429 | Retry later |
| Cell unavailable or timeout (10 s) | 503 / no answer | `cell.unreachable`; retry is safe (idempotent PUT) |
| Response code not of the form `^[a-z][a-z0-9_.]{0,100}$` | — | Recorded as `cell.error` (no untrusted text stored) |

Every attempt is stored in `cp.provisioning_request` and audited in the Control Plane (Q-20).

## 5. Versioning

- V-1. Paths are under `/v1`. Breaking changes (removed fields, changed meaning, new required fields) need `/v2`, served alongside `/v1` until every Control Plane caller has moved (N-1 compatibility, as for migrations).
- V-2. Additive changes (new optional fields, new problem codes) are allowed within `v1`; the Control Plane must ignore unknown response fields and treat unknown problem codes as failures.
- V-3. Signing keys rotate by publishing the new public key alongside the old one (`kid`), switching the signer, then removing the old key after the maximum token lifetime.

## 6. Security tests (existing evidence and gaps)

| Test | Where | Status |
|---|---|---|
| Idempotent creation with Control Plane IDs (H-PROV-01/02) | `apps/api/test/integration/http-p1-p2.integration.test.ts` | Passing |
| Provisioning identity denied every other route; others denied provisioning (H-PROV-03/04) | same | Passing |
| Unknown issuer, wrong audience, expired, malformed → 401, recorded | same | Passing |
| Invitation returned once; replay omits it (E-26) | same | Passing |
| Security-ops: scope, lifetime, MFA, recorded reads, redaction, pagination | `security-log-ops.integration.test.ts` (10) | Passing |
| Control Plane signs, the stand-in cell verifies every token; failure recorded, retry idempotent | `apps/control-plane/test/control-plane.integration.test.ts` | Passing |
| End-to-end Control Plane → running cell | `tools/local/demo-workflow.mjs` | Passing (local only) |
| **Gap:** a provisioning token for cell A refused by cell B (audience per cell) | — | To add when a second cell exists |
| **Gap:** key rotation (two `kid`s) | — | To add with V-3 |

## 7. Implementation notes

- Machine identity for provisioning is a key pair held by the Control Plane. In AWS it must be a KMS asymmetric key or a Secrets Manager secret readable only by the Control Plane role (D-025 approval).
- The cell's own outbound calls to the Control Plane are out of scope until C5 health export is specified.

## 8. Open items (need decisions, not invented here)

- O-1. Template publication from the Control Plane to cells (D-012 steps 2–5; U-012 to U-020).
- O-2. Organizations spanning cells (TQ-05).
- O-3. Re-issuing a first-administrator invitation when the creation response was lost (no cell endpoint today).
- O-4. Support sessions (`support_session` actor kind exists in the context model; no grant flow is defined).
- O-5. Who operates the security-operations issuer (the Control Plane's own identity capability, or a separate provider).
