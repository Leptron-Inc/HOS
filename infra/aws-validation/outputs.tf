output "database_endpoint" {
  value = aws_db_instance.this.address
}

output "database_master_secret_arn" {
  description = "Secrets Manager secret holding the RDS master password (read only by the tester)."
  value       = aws_db_instance.this.master_user_secret[0].secret_arn
}

output "runtime_role_arn" {
  value = aws_iam_role.runtime.arn
}

output "cognito_issuer" {
  value = "https://cognito-idp.${var.region}.amazonaws.com/${aws_cognito_user_pool.staff.id}"
}

output "cognito_domain" {
  value = "https://${aws_cognito_user_pool_domain.staff.domain}.auth.${var.region}.amazoncognito.com"
}

output "cognito_client_id" {
  value = aws_cognito_user_pool_client.web.id
}

# Settings for apps/api/.env during the test (no secrets).
output "api_env" {
  value = join("\n", [
    "AWS_REGION=${var.region}",
    "HOS_DOCUMENT_STORAGE=s3",
    "S3_DOCUMENT_BUCKET=${aws_s3_bucket.documents.id}",
    "S3_DOCUMENT_PREFIX=val/",
    "S3_DOCUMENT_KMS_KEY_ID=${aws_kms_key.this["documents"].arn}",
    "HOS_QUEUE_ADAPTER=sqs",
    "SQS_QUEUE_URL_PREFIX=https://sqs.${var.region}.amazonaws.com/${local.account_id}/${local.prefix}-",
    "HOS_SECRET_STORE=aws",
    "SECRETS_MANAGER_NAME_PREFIX=hos/val/connectors/",
    "SECRETS_MANAGER_KMS_KEY_ID=${aws_kms_key.this["secrets"].arn}",
    "HOS_LOG_SINK=cloudwatch",
    "CLOUDWATCH_LOG_GROUP=${aws_cloudwatch_log_group.app.name}",
    "CLOUDWATCH_LOG_STREAM=val",
  ])
}
