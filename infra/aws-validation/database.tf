# ---------------------------------------------------------------- RDS for PostgreSQL (gate G)
# Default VPC only, for a one-day test: no NAT, no extra networking cost. The instance is public
# for the window but reachable only from the tester's /32 and only with TLS (rds.force_ssl).
data "aws_vpc" "default" {
  default = true
}

data "aws_subnets" "default" {
  filter {
    name   = "vpc-id"
    values = [data.aws_vpc.default.id]
  }
}

resource "aws_db_subnet_group" "this" {
  name       = "${local.prefix}-db"
  subnet_ids = data.aws_subnets.default.ids
}

resource "aws_security_group" "db" {
  name        = "${local.prefix}-db"
  description = "HOS validation database: tester address only"
  vpc_id      = data.aws_vpc.default.id
}

resource "aws_vpc_security_group_ingress_rule" "tester" {
  security_group_id = aws_security_group.db.id
  cidr_ipv4         = var.tester_cidr
  ip_protocol       = "tcp"
  from_port         = 5432
  to_port           = 5432
  description       = "Tester (TLS enforced by rds.force_ssl)"
}

resource "aws_db_parameter_group" "this" {
  name   = "${local.prefix}-pg18"
  family = "postgres18"

  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
  # E-46 item 2: connections and DDL in the exported log.
  parameter {
    name  = "log_connections"
    value = "1"
  }
  parameter {
    name  = "log_disconnections"
    value = "1"
  }
  parameter {
    name  = "log_statement"
    value = "ddl"
  }
  dynamic "parameter" {
    for_each = var.enable_pgaudit ? [1] : []
    content {
      name         = "shared_preload_libraries"
      value        = "pgaudit"
      apply_method = "pending-reboot"
    }
  }
  dynamic "parameter" {
    for_each = var.enable_pgaudit ? [1] : []
    content {
      name  = "pgaudit.log"
      value = "ddl,role"
    }
  }
}

resource "aws_db_instance" "this" {
  identifier                      = "${local.prefix}-db"
  engine                          = "postgres"
  engine_version                  = var.postgres_version
  instance_class                  = var.db_instance_class
  allocated_storage               = 20
  storage_type                    = "gp3"
  storage_encrypted               = true
  db_name                         = "hos_val"
  username                        = "hos_master"
  manage_master_user_password     = true # master secret in Secrets Manager (E-46 item 1, B-1)
  db_subnet_group_name            = aws_db_subnet_group.this.name
  vpc_security_group_ids          = [aws_security_group.db.id]
  parameter_group_name            = aws_db_parameter_group.this.name
  publicly_accessible             = true
  multi_az                        = false
  backup_retention_period         = 1
  skip_final_snapshot             = true
  deletion_protection             = false
  apply_immediately               = true
  performance_insights_enabled    = false
  auto_minor_version_upgrade      = false
  enabled_cloudwatch_logs_exports = ["postgresql"]
}
