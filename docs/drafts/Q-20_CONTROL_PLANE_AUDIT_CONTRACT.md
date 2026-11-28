# Q-20: Control Plane audit contract

**Status:** DRAFT, awaiting founder approval (resolves module map question Q-20 once approved).
**Date:** 2026-11-29. **Contract version:** `q20.v1`.
**Derived from:** module map §1.2 (the Control Plane has its own audit capability), §1.1 (audit payload rules), D-012 (before/after, template version and reason are recorded), D-020, and the implementation in `apps/control-plane/db/migrations/0001_control_plane_registry.sql`, `src/infrastructure/database.ts` and `src/domain/registry.service.ts`.

## 1. Scope

Every Control Plane state change and every call to a cell is audited in the Control Plane's own database (`hos_cp`), separate from any cell. Cell-side effects are audited again by the cell (P7), linked by the correlation ID.

## 2. Record schema (`cp.audit_record`)

| Field | Type and rule |
|---|---|
| `sequence` | bigint, 1, 2, 3… with no gaps (single chain per Control Plane) |
| `id` | UUID |
| `recorded_at` | timestamptz (ISO 8601 UTC in the hash input) |
| `actor_subject` | The operator's verified `sub` (or the system subject for automated work) |
| `action` | `^cp\.[a-z0-9_.]{1,120}$` (catalogue in §4) |
| `entity_type`, `entity_id` | `^[a-z_]{1,64}$`; the entity's ID as text |
| `correlation_id` | UUID; the same value is sent to the cell as `X-Correlation-Id` |
| `payload` | JSON object: before/after values, reason, template version, cell result code. **Never** secrets, invitation tokens, keys or credentials |
| `previous_hash`, `record_hash` | 32 bytes each |

## 3. Integrity

- I-1. `record_hash = SHA-256(previous_hash ‖ canonical_json(record))`, where the record is `{id, sequence, recorded_at, actor_subject, action, entity_type, entity_id, correlation_id, payload}`, and canonical JSON sorts object keys recursively with no whitespace.
- I-2. The chain starts from 32 zero bytes. `cp.audit_head` holds the last sequence and hash; appends lock it (`FOR UPDATE`), so the chain stays linear under concurrency.
- I-3. The record is written in the same transaction as the change it describes.
- I-4. Append-only: the application role has `SELECT, INSERT` only, and a trigger rejects `UPDATE` and `DELETE` for every role, including the owner's ordinary DML.
- I-5. Verification recomputes every hash from the start; the result names the first broken sequence. Returned with every `GET /v1/audit` response (`verification`; permission `cp:audit:read`).

## 4. Action catalogue (implemented)

`cp.customer.created`, `cp.customer.provisioned`, `cp.customer.provisioning_failed`, `cp.property.provisioning_requested`, `cp.property.provisioning_completed`, `cp.property.provisioning_failed`, `cp.property.status_requested`, `cp.property.configuration_changed`, `cp.property.configuration_applied`, `cp.property.configuration_failed`, `cp.operator.granted`, `cp.operator.revoked`.

New actions are additive (same version). Renaming or removing one needs a new contract version.

## 5. Access

| Operation | Permission | Note |
|---|---|---|
| `GET /v1/audit?before=&limit=` (paged, newest first; limit ≤ 999, default 50) with the chain verification | `cp:audit:read` | Fresh MFA required (all Control Plane routes). Verification recomputes the whole chain on each call; it needs a separate route or caching as the chain grows |
| Change or delete | Nobody | Enforced by privileges and trigger |

## 6. Tests (existing)

`apps/control-plane/test/control-plane.integration.test.ts`: the chain verifies after real operations; the application role can't update or delete records (privilege error); the owner can't either (trigger). Live: the local workflow verified 95 records (2026-11-28).

## 7. Known limitations (not resolved by this contract)

- L-1. **Privileged administrators:** a database superuser or the table owner can disable the trigger or truncate the tail. As in the cell (E-44, E-46), this is detectable only with protection outside the database: export the chain head (sequence and hash) periodically to a store the database administrator can't alter (see E-46 draft). Not implemented.
- L-2. **JSON numbers:** payloads are stored as `jsonb`; numbers whose text form changes on storage (for example `1.0`) would fail verification. Payloads must use integers and strings (current code does).
- L-3. **Retention:** not defined (needs legal input, U-013 / U-020).
- L-4. **Reads of the audit log are not themselves audited.** Whether they must be is a decision for this contract (the cell's security log records its reads).
