# ---------------------------------------------------------------- KMS keys
resource "aws_kms_key" "this" {
  for_each                = toset(["documents", "queues", "secrets"])
  description             = "${local.prefix} ${each.key}"
  enable_key_rotation     = true
  deletion_window_in_days = 7
}

resource "aws_kms_alias" "this" {
  for_each      = aws_kms_key.this
  name          = "alias/${local.prefix}-${each.key}"
  target_key_id = each.value.key_id
}

# ---------------------------------------------------------------- S3 documents (P5)
resource "aws_s3_bucket" "documents" {
  bucket        = "${local.prefix}-documents-${local.account_id}"
  force_destroy = true # disposable test data only
}

resource "aws_s3_bucket_public_access_block" "documents" {
  bucket                  = aws_s3_bucket.documents.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "documents" {
  bucket = aws_s3_bucket.documents.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "documents" {
  bucket = aws_s3_bucket.documents.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.this["documents"].arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_policy" "documents" {
  bucket = aws_s3_bucket.documents.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.documents.arn, "${aws_s3_bucket.documents.arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "DenyUnencryptedPuts"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.documents.arn}/*"
        Condition = { StringNotEquals = { "s3:x-amz-server-side-encryption" = "aws:kms" } }
      },
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.documents]
}

# ---------------------------------------------------------------- SQS FIFO (P3)
resource "aws_sqs_queue" "dead_letter" {
  for_each                  = local.queues
  name                      = "${local.prefix}-${each.value}-dlq.fifo"
  fifo_queue                = true
  message_retention_seconds = 86400
  kms_master_key_id         = aws_kms_key.this["queues"].arn
}

resource "aws_sqs_queue" "subscriber" {
  for_each                    = local.queues
  name                        = "${local.prefix}-${each.value}.fifo"
  fifo_queue                  = true
  content_based_deduplication = false # the relay sends explicit deduplication IDs
  deduplication_scope         = "messageGroup"
  fifo_throughput_limit       = "perMessageGroupId"
  visibility_timeout_seconds  = 60
  message_retention_seconds   = 86400
  kms_master_key_id           = aws_kms_key.this["queues"].arn
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dead_letter[each.key].arn
    maxReceiveCount     = 5
  })
}

# ---------------------------------------------------------------- CloudWatch Logs (P6)
resource "aws_cloudwatch_log_group" "app" {
  name              = "/${local.prefix}/app"
  retention_in_days = 1
}
