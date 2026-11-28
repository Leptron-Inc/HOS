# Step 2: CREATES BILLABLE RESOURCES from the reviewed plan. Requires the founder's approval.
param(
  [Parameter(Mandatory)][ValidateRange(1, 50)][int]$ApprovedBudgetUsd,
  [Parameter(Mandatory)][string]$ApprovalReference,
  [string]$Tofu
)
. (Join-Path $PSScriptRoot 'common.ps1')
$plan = Join-Path $Work 'validation.plan'
if (-not (Test-Path $plan)) { throw 'Run plan.ps1 first and review its output.' }
$typed = Read-Host "Type APPLY to create billable AWS resources (budget USD $ApprovedBudgetUsd, approval '$ApprovalReference')"
if ($typed -ne 'APPLY') { 'Cancelled. Nothing was created.'; return }
"$(Get-Date -Format o) apply approved=$ApprovalReference budget=$ApprovedBudgetUsd" | Add-Content (Join-Path $Work 'run.log')
$t = Get-Tofu $Tofu
& $t "-chdir=$Infra" apply -input=false "-state=$State" $plan
& $t "-chdir=$Infra" output "-state=$State" -raw api_env | Set-Content (Join-Path $Work 'api.env')
"Created. Settings for the API: $(Join-Path $Work 'api.env'). Run verify.ps1, then teardown.ps1 today."
