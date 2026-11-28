# AWS validation run (Phase 1 gates E–H, G, Cognito, E-46)

**Creates billable AWS resources. Do not run `apply.ps1` without the founder's written approval of the plan, account, region and budget (D-025).** The plan, costs and pass criteria are in [docs/drafts/AWS_VALIDATION_PLAN.md](../../docs/drafts/AWS_VALIDATION_PLAN.md); the definitions are in [infra/aws-validation](../../infra/aws-validation).

Requirements: OpenTofu ≥ 1.13 on `PATH` (or `-Tofu <path>`), AWS CLI v2, credentials for the validation operator role (`docs/drafts/aws-validation-iam/validation-operator.json`) with MFA, Node and the local toolchain.

| Step | Command | Touches AWS |
|---|---|---|
| 0. Variables | Copy `infra/aws-validation/validation.tfvars.example` to `validation.tfvars` and fill it in | No |
| 1. Plan | `tools/aws-validation/plan.ps1` | Read-only calls (free) |
| 2. Apply | `tools/aws-validation/apply.ps1 -ApprovedBudgetUsd 5 -ApprovalReference "<founder approval>"` | **Creates resources** |
| 3. Verify | `tools/aws-validation/verify.ps1` (prints each pass/fail; runs the test plan steps that are scripted) | Uses them |
| 4. Teardown | `tools/aws-validation/teardown.ps1` (destroy, then a tag sweep that must find nothing) | Deletes them |

Teardown runs the same day. KMS keys stay in pending deletion for 7 days (not billed). The local state file is deleted by teardown; nothing about the run is kept except the verification log written to `.local/aws-validation/`.
