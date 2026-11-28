# Shared settings for the AWS validation scripts. Never applies anything by itself.
$ErrorActionPreference = 'Stop'
$Root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$Infra = Join-Path $Root 'infra\aws-validation'
$Work = Join-Path $Root '.local\aws-validation'
New-Item -ItemType Directory -Force $Work | Out-Null
$env:TF_DATA_DIR = Join-Path $Work 'tofu-data'
$TfVars = Join-Path $Infra 'validation.tfvars'
$State = Join-Path $Work 'terraform.tfstate'
function Get-Tofu([string]$Path) {
  if ($Path) { return $Path }
  $cmd = Get-Command tofu -ErrorAction SilentlyContinue
  if ($null -eq $cmd) { throw 'OpenTofu (tofu) not found; pass -Tofu <path>.' }
  return $cmd.Source
}
if (-not (Test-Path $TfVars)) { throw "Missing $TfVars (copy validation.tfvars.example)." }
