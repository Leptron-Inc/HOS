variable "region" {
  description = "AWS region approved for the validation run (production region is still open, U-012)."
  type        = string
}

variable "expires_on" {
  description = "Date (YYYY-MM-DD) by which every resource must be destroyed; written as a tag."
  type        = string
  validation {
    condition     = can(regex("^\\d{4}-\\d{2}-\\d{2}$", var.expires_on))
    error_message = "expires_on must be YYYY-MM-DD."
  }
}

variable "alert_email" {
  description = "Address that receives the budget alerts."
  type        = string
}

variable "budget_limit_usd" {
  description = "Budget alarm (actual spend) in USD; the plan's ceiling is 5, alarm at 10."
  type        = number
  default     = 10
}

variable "tester_cidr" {
  description = "The tester's public IPv4 address as a /32; the only source allowed to reach the database."
  type        = string
  validation {
    condition     = can(cidrhost(var.tester_cidr, 0)) && endswith(var.tester_cidr, "/32")
    error_message = "tester_cidr must be a single address (/32)."
  }
}

variable "postgres_version" {
  description = "RDS for PostgreSQL engine version (18.7 is the version the suites run on)."
  type        = string
  default     = "18.7"
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.micro"
}

variable "enable_pgaudit" {
  description = "Load pgaudit (E-46 item 2). Needs founder approval of the extension (B-01)."
  type        = bool
  default     = false
}

variable "subscribers" {
  description = "Event subscribers, one FIFO queue each (worker-runtime CONSUMER_GRANTS)."
  type        = list(string)
  default = [
    "workflow.triggers",
    "configuration.property_provisioned",
    "iam.data_request_erasure",
    "security.data_request_completion",
  ]
}

variable "cognito_domain_prefix" {
  description = "Globally unique prefix for the Cognito managed-login domain."
  type        = string
}

variable "web_origin" {
  description = "Origin of the hotel web app used in the test (callback and sign-out URLs)."
  type        = string
  default     = "http://localhost:5173"
}
