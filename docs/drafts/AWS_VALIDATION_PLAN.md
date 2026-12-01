# AWS validation plan: Phase 1 external gates

**Status:** DRAFT, awaiting founder approval under D-025. **Nothing here has been created; no spend has occurred.**
**Date:** 2026-11-29.
**Purpose:** close the Phase 1 gates that need real AWS: RDS compatibility, S3/KMS, SQS FIFO, Secrets Manager, CloudWatch Logs (closure items E–H), the Cognito MFA test (identity draft §5), and the E-46 controls (E-46 draft).
**Runtime IAM per adapter:** already in [apps/api/AWS_ADAPTERS.md](../../apps/api/AWS_ADAPTERS.md); not repeated here.

## 1. Shape of the test

- One AWS account (or a sandbox account under the organization), one region chosen by the founder. Production region is still open (U-012); the test region need not be it. **Verified 2026-11-29 (AWS release calendar and version notes):** RDS for PostgreSQL 18 is generally available since 14 Nov 2025 (18.0 was preview only); minors 18.1–18.7 are listed, 18.7 released on RDS 26 Nov 2026; standard support until 28 Feb 2031. `pgaudit` is supported on 18.1–18.7. Use **18.7**, the version the Linux suite ran on. Regional availability of 18.7 in the chosen region must still be checked in the console (`aws rds describe-db-engine-versions --engine postgres --engine-version 18.7`).
- Every resource is named `hos-val-*` and tagged `project=hos-validation`, `expires=<date>`. Created and destroyed by hand or a short script; no OpenTofu state is kept (OpenTofu is D-023, not yet set up).
- Window: one working day; teardown the same day. AWS Budget alarm at USD 10 (actual) and USD 5 (forecast) **before** anything is created.
- Test data only. No customer or personal data.

## 2. Resources and estimated cost

**Verified on AWS pricing pages 2026-11-29:** public IPv4 USD 0.005/hour; KMS USD 1/key-month prorated hourly, **no charge while scheduled for deletion**, 20,000 requests/month free. **Not verified:** RDS instance and gp3 prices (the RDS pricing page loads them by script); the RDS figures below are estimates to confirm in the AWS Pricing Calculator for the chosen region. RDS bills per second with a 10-minute minimum. Free-tier or credit coverage would reduce these further.

| # | Resource | Configuration | Est. cost for a one-day test |
|---|---|---|---|
| 1 | RDS for PostgreSQL | `db.t4g.micro`, single-AZ, 20 GB gp3, PostgreSQL 18, encrypted, no Performance Insights, backups 1 day, publicly accessible **only** for the window, security group allowing the tester's IP on 5432, `rds.force_ssl = 1` | ≈ USD 0.15 compute (8 h at ≈ 0.016/h, **unverified**) + ≈ 0.10 storage (unverified) + USD 0.04 public IPv4 (8 h, verified) |
| 2 | KMS customer-managed keys | 3 keys: documents, queue, secrets (plus the RDS default `aws/rds` key, free) | ≈ USD 0.10 for the day (USD 1/key-month prorated); no charge during the 7-day pending-deletion wait |
| 3 | S3 bucket | Private, Block Public Access, versioning on, SSE-KMS default, TLS-only bucket policy | < USD 0.01 |
| 4 | SQS FIFO queues | 1 queue + 1 dead-letter queue, SSE-KMS | USD 0.00 (within 1M requests free) |
| 5 | Secrets Manager | ≤ 3 secrets (connector test, RDS master secret) | ≈ USD 0.05 (prorated USD 0.40/secret-month) |
| 6 | CloudWatch Logs | 2 log groups (application, RDS `postgresql` export), 1-day retention | < USD 0.10 (ingestion USD 0.50/GB; < 0.1 GB) |
| 7 | CloudTrail | Existing free management-event trail, or one trail to the S3 bucket | USD 0.00 for the first management copy |
| 8 | Cognito user pool | Essentials, < 10 MAU, TOTP only (no SMS) | USD 0.00 (free tier) |
| 9 | IAM roles/policies, Budgets | 2 roles (§4); 1 budget | USD 0.00 |
| | **Total** | | **≈ USD 1–2; ceiling USD 5 (budget alarm at 10)** |

**Excluded (need separate approval, would add cost):** Multi-AZ, RDS Proxy, a second account for E-46, `pgaudit` log volume at scale, S3 data events in CloudTrail, NAT gateways, EC2 runners.

## 3. Test steps and pass criteria

| Step | Gate | Command / action | Pass |
|---|---|---|---|
| 1 | RDS bootstrap (G) | Bootstrap as the RDS master user: `HOS_DB_ADMIN_URL=postgres://<master>@<endpoint>:5432/hos_val?sslmode=verify-full node dist/kernel/database/migration/cli.js bootstrap`, then `migrate` | All bootstrap revisions apply; 18 migrations apply; role memberships `WITH INHERIT FALSE, SET TRUE` accepted |
| 2 | RDS behaviour (G) | Run the integration suite against RDS: `HOS_TEST_ADMIN_URL=<master URL> pnpm --filter @hos/api test:integration` | 142/142, or each difference recorded |
| 3 | RDS limits (G, E-44) | As master: attempt `SET session_replication_role = replica` (H-HIST-11) | Result recorded: whether `rds_superuser` can bypass triggers |
| 4 | `LISTEN/NOTIFY` (C) | Two API processes against RDS; revoke a role on one | Enforced on the other within ~1 s |
| 5 | S3/KMS (E) | API with `HOS_DOCUMENT_STORAGE=s3`; run `p5-documents.integration.test.ts` | Pass; objects SSE-KMS with the encryption context; non-TLS request denied |
| 6 | SQS FIFO (F) | Worker with `HOS_QUEUE_ADAPTER=sqs`; run `sqs-outbox.integration.test.ts` against real SQS | Pass; duplicates deduplicated; redrive to the DLQ after max receives |
| 7 | Secrets Manager (G) | `HOS_SECRET_STORE=aws`; connector create, rotate, read | Pass; no secret value in logs |
| 8 | CloudWatch (H) | `HOS_LOG_SINK=cloudwatch` with `CLOUDWATCH_LOG_GROUP`; drive requests | Redacted lines in the log group; `hos_log_export_lines{state="dropped"}` 0 |
| 9 | Cognito (A) | Identity draft §5 | Privileged route 403 without MFA, 200 with; stale after refresh |
| 10 | E-46 (F) | E-46 draft §2–§4 acceptance tests that fit one account | Recorded per test |
| 11 | Teardown | Delete in reverse order; schedule KMS key deletion (7 days); confirm with Tag Editor that no `project=hos-validation` resource remains except pending-deletion keys | Nothing left running |

Environment variable names in steps 5–8 must match `apps/api/.env.example`; check them there before the run.

## 4. IAM for the test

- [`aws-validation-iam/validation-operator.json`](aws-validation-iam/validation-operator.json): the person running the test creates and deletes only `hos-val-*` resources tagged `project=hos-validation`. MFA required.
- [`aws-validation-iam/validation-runtime.json`](aws-validation-iam/validation-runtime.json): the role the HOS processes use during the test: the union of the `AWS_ADAPTERS.md` runtime policies, restricted to the `hos-val-*` names.

Both are drafts for review. RDS creation also needs the service-linked role `AWSServiceRoleForRDS` (created by AWS on first use).

## 5. Approvals needed

1. D-025 spend approval for §2 (ceiling USD 5, alarm USD 10).
2. Account and region.
3. Whether E-46 tests use a second (security) account now or later.
4. Who runs the test (holder of the operator role, with MFA).
