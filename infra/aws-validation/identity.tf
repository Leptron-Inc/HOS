# ---------------------------------------------------------------- Cognito (D-021 evaluation, §5)
# Staff realm only, MFA required (TOTP), Essentials plan (free tier below 10,000 MAU).
resource "aws_cognito_user_pool" "staff" {
  name                = "${local.prefix}-staff"
  mfa_configuration   = "ON"
  user_pool_tier      = "ESSENTIALS"
  deletion_protection = "INACTIVE"

  software_token_mfa_configuration {
    enabled = true
  }

  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  password_policy {
    minimum_length    = 14
    require_lowercase = true
    require_uppercase = true
    require_numbers   = true
    require_symbols   = true
  }
}

resource "aws_cognito_user_pool_client" "web" {
  name                                 = "${local.prefix}-web"
  user_pool_id                         = aws_cognito_user_pool.staff.id
  generate_secret                      = false # public browser client: PKCE
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = ["${var.web_origin}/auth/callback"]
  logout_urls                          = ["${var.web_origin}/"]
  explicit_auth_flows                  = ["ALLOW_REFRESH_TOKEN_AUTH", "ALLOW_USER_SRP_AUTH"]
  prevent_user_existence_errors        = "ENABLED"
  enable_token_revocation              = true
  access_token_validity                = 60
  id_token_validity                    = 60
  refresh_token_validity               = 8
  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "hours"
  }
}

resource "aws_cognito_user_pool_domain" "staff" {
  domain       = var.cognito_domain_prefix
  user_pool_id = aws_cognito_user_pool.staff.id
}

# ---------------------------------------------------------------- runtime role for the test
# The HOS processes in the test run as this role (assumed by the tester, MFA required). Its policy
# is the union of the AWS_ADAPTERS.md runtime policies, restricted to the hos-val-* resources.
resource "aws_iam_role" "runtime" {
  name                 = "${local.prefix}-runtime"
  max_session_duration = 3600
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = "arn:${data.aws_partition.current.partition}:iam::${local.account_id}:root" }
      Action    = "sts:AssumeRole"
      Condition = { Bool = { "aws:MultiFactorAuthPresent" = "true" } }
    }]
  })
}

resource "aws_iam_role_policy" "runtime" {
  name = "${local.prefix}-runtime"
  role = aws_iam_role.runtime.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "DocumentsS3"
        Effect   = "Allow"
        Action   = ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion", "s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource = "${aws_s3_bucket.documents.arn}/*"
      },
      {
        Sid      = "DocumentsList"
        Effect   = "Allow"
        Action   = "s3:ListBucketVersions"
        Resource = aws_s3_bucket.documents.arn
      },
      {
        Sid      = "Queues"
        Effect   = "Allow"
        Action   = ["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes", "sqs:GetQueueUrl"]
        Resource = concat([for q in aws_sqs_queue.subscriber : q.arn], [for q in aws_sqs_queue.dead_letter : q.arn])
      },
      {
        Sid      = "ConnectorSecrets"
        Effect   = "Allow"
        Action   = ["secretsmanager:CreateSecret", "secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue", "secretsmanager:DeleteSecret", "secretsmanager:TagResource"]
        Resource = "arn:${data.aws_partition.current.partition}:secretsmanager:${var.region}:${local.account_id}:secret:hos/val/connectors/*"
      },
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.app.arn}:log-stream:*"
      },
      {
        Sid      = "KeysViaServicesOnly"
        Effect   = "Allow"
        Action   = ["kms:GenerateDataKey", "kms:Decrypt"]
        Resource = [for k in aws_kms_key.this : k.arn]
        Condition = { StringEquals = { "kms:ViaService" = [
          "s3.${var.region}.amazonaws.com",
          "sqs.${var.region}.amazonaws.com",
          "secretsmanager.${var.region}.amazonaws.com",
        ] } }
      },
    ]
  })
}
