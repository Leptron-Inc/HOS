# Step 1: shows what would be created. Read-only AWS calls; creates nothing.
param([string]$Tofu)
. (Join-Path $PSScriptRoot 'common.ps1')
$t = Get-Tofu $Tofu
& $t "-chdir=$Infra" init -input=false -backend=false
& $t "-chdir=$Infra" plan -input=false "-var-file=$TfVars" "-state=$State" "-out=$(Join-Path $Work 'validation.plan')"
'Review the plan. Nothing has been created.'
