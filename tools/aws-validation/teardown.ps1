# Step 4: destroys everything created by apply.ps1, then sweeps for anything still tagged.
param([string]$Tofu)
. (Join-Path $PSScriptRoot 'common.ps1')
$t = Get-Tofu $Tofu
& $t "-chdir=$Infra" destroy -input=false -auto-approve "-var-file=$TfVars" "-state=$State"
$region = (Select-String -Path $TfVars -Pattern '^region\s*=\s*"([^"]+)"').Matches[0].Groups[1].Value
$left = aws resourcegroupstaggingapi get-resources --region $region --tag-filters Key=project,Values=hos-validation --output json | ConvertFrom-Json
$remaining = @($left.ResourceTagMappingList | Where-Object { $_.ResourceARN -notmatch ':kms:' })
"$(Get-Date -Format o) teardown remaining=$($remaining.Count)" | Add-Content (Join-Path $Work 'run.log')
if ($remaining.Count -gt 0) {
  'RESOURCES STILL PRESENT (delete them now):'; $remaining.ResourceARN
} else {
  'Teardown complete. KMS keys are pending deletion (7 days, not billed).'
  Remove-Item $State, "$State.backup", (Join-Path $Work 'validation.plan') -ErrorAction SilentlyContinue
}
