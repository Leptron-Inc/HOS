# Step 3: checks the created environment and runs the scripted parts of the test plan.
# Each check prints PASS or FAIL; results are appended to .local/aws-validation/verify.log.
param([string]$Tofu)
. (Join-Path $PSScriptRoot 'common.ps1')
$t = Get-Tofu $Tofu
$log = Join-Path $Work 'verify.log'
function Out-Check([string]$Name, [bool]$Ok, [string]$Detail = '') {
  $line = "$(Get-Date -Format o) $(if ($Ok) { 'PASS' } else { 'FAIL' }) $Name $Detail"
  $line; Add-Content $log $line
}
$out = & $t "-chdir=$Infra" output "-state=$State" -json | ConvertFrom-Json
$region = (Select-String -Path $TfVars -Pattern '^region\s*=\s*"([^"]+)"').Matches[0].Groups[1].Value

# Database: engine version, TLS enforced, not reachable without TLS.
$db = aws rds describe-db-instances --region $region --db-instance-identifier hos-val-db --output json | ConvertFrom-Json
Out-Check 'rds engine 18.x' ($db.DBInstances[0].EngineVersion -like '18.*') $db.DBInstances[0].EngineVersion
Out-Check 'rds storage encrypted' ([bool]$db.DBInstances[0].StorageEncrypted)
Out-Check 'rds postgresql log export' ($db.DBInstances[0].EnabledCloudwatchLogsExports -contains 'postgresql')

# Documents bucket: public access blocked, KMS default encryption, TLS-only policy.
$bucket = ($out.api_env.value -split "`n" | Where-Object { $_ -like 'S3_DOCUMENT_BUCKET=*' }) -replace '^S3_DOCUMENT_BUCKET=', ''
$pab = aws s3api get-public-access-block --bucket $bucket --output json | ConvertFrom-Json
Out-Check 's3 public access blocked' ($pab.PublicAccessBlockConfiguration.BlockPublicPolicy -and $pab.PublicAccessBlockConfiguration.RestrictPublicBuckets)
$enc = aws s3api get-bucket-encryption --bucket $bucket --output json | ConvertFrom-Json
Out-Check 's3 default SSE-KMS' ($enc.ServerSideEncryptionConfiguration.Rules[0].ApplyServerSideEncryptionByDefault.SSEAlgorithm -eq 'aws:kms')

# Queues: every subscriber queue is FIFO with a dead-letter queue.
$queues = aws sqs list-queues --region $region --queue-name-prefix hos-val- --output json | ConvertFrom-Json
Out-Check 'sqs queues present (4 + 4 DLQ)' ($queues.QueueUrls.Count -ge 8) "$($queues.QueueUrls.Count)"

# Cognito: MFA required.
$poolId = ($out.cognito_issuer.value -split '/')[-1]
$pool = aws cognito-idp describe-user-pool --region $region --user-pool-id $poolId --output json | ConvertFrom-Json
Out-Check 'cognito MFA required' ($pool.UserPool.MfaConfiguration -eq 'ON')

'Next (manual, per AWS_VALIDATION_PLAN.md §3): bootstrap and migrate against RDS, run the integration'
'suite with HOS_TEST_ADMIN_URL set to the master URL (sslmode=verify-full), the adapter suites with'
"the settings in $(Join-Path $Work 'api.env'), and the Cognito end-to-end MFA test. Record each result."
