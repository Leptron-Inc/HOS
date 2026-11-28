# E-46: independent tamper detection for privileged access — implementation specification

**Status:** DRAFT, awaiting founder approval. Items 1–3 need AWS resources (D-025) and are **not implemented**. They are required by the approved tenancy specification (E-46) and are **not deferred** by this document; deferring any of them needs an explicit founder decision.
**Date:** 2026-11-29.
**Source requirement:** tenancy specification revision 2.1, E-44 and E-46 (approved). Details "in the security and audit specification", which is not written; this draft supplies the E-46 part of it.

## 1. Status of the five E-46 items

| Item | Requirement | Status |
|---|---|---|
| 1 | Administrator credentials are break-glass only: MFA, short-lived access, audited request | **Not implemented** (§2) |
| 2 | Privileged sessions and DDL logged to a destination the database administrator can't alter | **Not implemented** (§3). The CloudWatch application-log sink (closure item H) is a building block, not this control |
| 3 | CloudTrail records RDS control-plane actions | **Not implemented** (§4) |
| 4 | Catalog checks (H-MIG-13, H-DEF) on a schedule from a monitoring identity, alerting on drift | **Implemented:** `apps/api/src/platform/worker/integrity-monitor.ts` as `hos_monitor` every 15 minutes (forced RLS, history guards, definer-function owners, both hash chains); metric `hos_integrity_violations_total`, error log `integrity_violation`. Alert routing needs CloudWatch alarms (§5) |
| 5 | History cross-checked against hash-chained audit records | **Implemented:** same monitor (every audited history version must have an audit record) |

## 2. Item 1: break-glass administrator access

**Design:**
- B-1. The RDS master password lives only in Secrets Manager (RDS-managed master secret), encrypted with a dedicated KMS key. No person holds it day to day.
- B-2. One IAM role, `hos-<env>-db-breakglass`, can read that secret and connect (`rds-db:connect` for IAM database authentication where used). Its trust policy allows assumption only:
  - by named IAM Identity Center users in a `BreakGlass` group;
  - with `aws:MultiFactorAuthPresent = true` and `aws:MultiFactorAuthAge ≤ 900`;
  - with `MaxSessionDuration` 3,600 seconds;
  - and requires a `SourceIdentity` (the person) so CloudTrail attributes every action.
- B-3. Request and approval: a ticket (reason, scope, expected duration) approved by a second person **before** assumption; the ticket ID is passed as a session tag. The approval tool is a founder decision (§6).
- B-4. Every assumption raises an alert (EventBridge rule on `AssumeRole` for that role → SNS to the security contact).
- B-5. After use, the master secret is rotated (Secrets Manager rotation) and the session reviewed against database logs (§3).
- B-6. Application roles never use the master credential; the bootstrap runs from the gated pipeline (C-23) under the same break-glass controls.

**Acceptance tests:** assumption without MFA denied; assumption by a user outside the group denied; session lasts at most one hour; the alert fires; CloudTrail shows `SourceIdentity` and the ticket tag; the secret version changes after rotation.

## 3. Item 2: database logs outside the administrator's reach

**Design:**
- L-1. RDS parameter group: `log_connections = 1`, `log_disconnections = 1`, `log_statement = 'ddl'`, and `pgaudit` with `pgaudit.log = 'ddl, role'` and `pgaudit.log_relation = off`, **if** the founder approves the extension (B-01) and its log volume (D-025). Without `pgaudit`, `log_statement = 'ddl'` plus connection logs is the minimum.
- L-2. Export the `postgresql` log to CloudWatch Logs (`EnableCloudwatchLogsExports`).
- L-3. The log group is in a **separate security account** (or, minimum, protected by an IAM boundary): a subscription filter streams to a destination in that account; the workload account's roles (including break-glass) have no `logs:Delete*`, `logs:PutRetentionPolicy` or subscription-change rights there.
- L-4. Retention: per legal input (U-013, U-020); until set, 400 days as a proposal for approval.
- L-5. Alerts (metric filters): any DDL outside a pipeline deployment window; any login as the master user; `session_replication_role` set to `replica` (the H-HIST-11 bypass); `ALTER ... DISABLE TRIGGER`; `DROP TRIGGER`.
- L-6. The cell's audit and security-log chain heads, and the Control Plane's (Q-20 L-1), are written hourly by the monitor to the same protected destination, so truncating a chain tail is detectable.

**Acceptance tests:** a DDL statement appears in the protected log within 5 minutes; the workload account can't delete or change the protected log group (AccessDenied); setting `session_replication_role` raises the alert; the chain-head export shows a mismatch after a simulated tail deletion on a disposable database.

**Code still needed (small, after approval):** chain-head export from `integrity-monitor.ts` (L-6), using the existing CloudWatch sink or a dedicated log stream.

## 4. Item 3: CloudTrail

**Design:**
- C-1. An organization trail (or account trail) for management events in all regions, with log-file validation on, written to an S3 bucket in the security account with Object Lock (compliance mode) and a KMS key the workload account can't administer.
- C-2. CloudTrail → CloudWatch Logs in the security account; alerts on RDS `ModifyDBInstance` (master password reset), `ModifyDBParameterGroup`, `RestoreDBInstance*`, `DeleteDBInstance`, snapshot sharing (`ModifyDBSnapshotAttribute`), KMS key policy changes and `StopLogging`/`DeleteTrail`.
- C-3. Data events (S3 object-level for sensitive document buckets) only if approved (cost, D-025).

**Acceptance tests:** a parameter-group change appears in the trail and raises the alert; `aws cloudtrail validate-logs` passes; the workload account can't stop the trail or delete its objects.

## 5. Alert routing (item 4 completion)

CloudWatch alarm on `hos_integrity_violations_total > 0` and on a missing `hos_integrity_last_run_timestamp_seconds` for 30 minutes, sent through SNS to the security contact. Needs the metrics export path from the operations port (a CloudWatch agent or OTLP metrics), which is an infrastructure decision.

## 6. Founder decisions required

1. Approve the AWS resources and costs (see `AWS_VALIDATION_PLAN.md`).
2. Separate security account (recommended) or single-account boundary.
3. Approve `pgaudit` (B-01) and log retention.
4. Choose the break-glass approval mechanism and the security contact.
5. Approve this specification, or record which items are explicitly deferred.
