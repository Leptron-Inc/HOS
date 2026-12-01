# HOS Phase 1 AWS validation environment (docs/drafts/AWS_VALIDATION_PLAN.md).
#
# DISPOSABLE and BILLABLE. Nothing here may be applied without the founder's explicit approval of
# the exact plan and budget (D-025). Every resource is named hos-val-*, tagged
# project=hos-validation, and destroyed the same day (tools/aws-validation/teardown.ps1).
# State is local and is deleted with the environment; no backend is configured on purpose.

terraform {
  required_version = ">= 1.13.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = {
      project = "hos-validation"
      expires = var.expires_on
      owner   = "leptron-hos"
    }
  }
}

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  prefix     = "hos-val"
  account_id = data.aws_caller_identity.current.account_id
  # One FIFO queue (and dead-letter queue) per subscriber: <prefix><subscriber, '.' -> '-'>.fifo
  # (apps/api/src/kernel/queue/sqs-queue.ts).
  queues = { for s in var.subscribers : s => replace(s, ".", "-") }
}

# ---------------------------------------------------------------- budget (created first)
resource "aws_budgets_budget" "validation" {
  name         = "${local.prefix}-budget"
  budget_type  = "COST"
  limit_amount = tostring(var.budget_limit_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  cost_filter {
    name   = "TagKeyValue"
    values = ["user:project$hos-validation"]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 50
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
  }
}
