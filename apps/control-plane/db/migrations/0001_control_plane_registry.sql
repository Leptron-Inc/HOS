-- Control Plane registry (module map C1 Customer Management, C2 Property Management, Tier 0 minimal).
-- Separate database from every cell (map §1.2). Holds only allowlisted Control Plane data: customer
-- organizations, property registrations, provisioning requests, operator grants and the Control
-- Plane's own append-only, hash-chained audit record (Q-20: contract not yet approved; provisional).

CREATE SCHEMA cp AUTHORIZATION hos_cp_owner;
GRANT USAGE ON SCHEMA cp TO hos_cp_app;

CREATE TABLE cp.operator_grant (
  subject       text        PRIMARY KEY CHECK (subject ~ '^[A-Za-z0-9@._:-]{1,200}$'),
  display_name  text        NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  permissions   text[]      NOT NULL CHECK (permissions <@ ARRAY['cp:customer:read', 'cp:customer:manage',
                                            'cp:property:provision', 'cp:operator:manage', 'cp:audit:read']::text[]),
  status        text        NOT NULL CHECK (status IN ('active', 'revoked')),
  version       integer     NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    text        NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    text        NOT NULL
);

CREATE TABLE cp.customer_organization (
  id                       uuid        PRIMARY KEY,
  display_name             text        NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  cell_id                  text        NOT NULL CHECK (cell_id ~ '^[a-z0-9-]{1,64}$'),
  first_admin_display_name text        NOT NULL CHECK (length(first_admin_display_name) BETWEEN 1 AND 200),
  provisioning_status      text        NOT NULL CHECK (provisioning_status IN ('pending', 'provisioned', 'failed')),
  invitation_issued_at     timestamptz,
  last_error               text        CHECK (last_error ~ '^[a-z][a-z0-9_.]{0,127}$'),
  version                  integer     NOT NULL DEFAULT 1,
  created_at               timestamptz NOT NULL DEFAULT now(),
  created_by               text        NOT NULL,
  updated_at               timestamptz NOT NULL DEFAULT now(),
  updated_by               text        NOT NULL
);

CREATE TABLE cp.property_registration (
  id                 uuid        PRIMARY KEY,
  organization_id    uuid        NOT NULL REFERENCES cp.customer_organization (id),
  display_name       text        NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  country_code       text        NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  requested_status   text        NOT NULL CHECK (requested_status IN ('active', 'inactive')),
  lifecycle_status   text        NOT NULL CHECK (lifecycle_status IN ('pending', 'active', 'inactive', 'failed')),
  configuration      jsonb       NOT NULL DEFAULT '{}',
  config_version     integer     NOT NULL DEFAULT 1 CHECK (config_version >= 1),
  applied_config_version integer NOT NULL DEFAULT 0 CHECK (applied_config_version >= 0),
  last_error         text        CHECK (last_error ~ '^[a-z][a-z0-9_.]{0,127}$'),
  version            integer     NOT NULL DEFAULT 1,
  created_at         timestamptz NOT NULL DEFAULT now(),
  created_by         text        NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         text        NOT NULL
);
CREATE INDEX property_registration_org_idx ON cp.property_registration (organization_id, created_at);

-- Every call to a cell's provisioning API, with its outcome (map C2 ProvisioningRequest).
CREATE TABLE cp.provisioning_request (
  id              uuid        PRIMARY KEY,
  organization_id uuid        NOT NULL REFERENCES cp.customer_organization (id),
  property_id     uuid        REFERENCES cp.property_registration (id),
  step            text        NOT NULL CHECK (step IN ('organization', 'property', 'configuration')),
  outcome         text        NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
  http_status     integer,
  error_code      text        CHECK (error_code ~ '^[a-z][a-z0-9_.]{0,127}$'),
  correlation_id  uuid        NOT NULL,
  requested_by    text        NOT NULL,
  started_at      timestamptz NOT NULL,
  completed_at    timestamptz NOT NULL
);
CREATE INDEX provisioning_request_org_idx ON cp.provisioning_request (organization_id, completed_at DESC);

CREATE TABLE cp.audit_record (
  sequence        bigint      PRIMARY KEY CHECK (sequence >= 1),
  id              uuid        NOT NULL UNIQUE,
  recorded_at     timestamptz NOT NULL,
  actor_subject   text        NOT NULL,
  action          text        NOT NULL CHECK (action ~ '^cp\.[a-z0-9_.]{1,120}$'),
  entity_type     text        NOT NULL CHECK (entity_type ~ '^[a-z_]{1,64}$'),
  entity_id       text        NOT NULL,
  correlation_id  uuid        NOT NULL,
  payload         jsonb       NOT NULL,
  previous_hash   bytea       NOT NULL CHECK (length(previous_hash) = 32),
  record_hash     bytea       NOT NULL CHECK (length(record_hash) = 32)
);
CREATE TABLE cp.audit_head (
  id             integer PRIMARY KEY CHECK (id = 1),
  last_sequence  bigint  NOT NULL,
  last_hash      bytea   NOT NULL CHECK (length(last_hash) = 32)
);
INSERT INTO cp.audit_head (id, last_sequence, last_hash) VALUES (1, 0, decode(repeat('00', 32), 'hex'));

-- Audit records are never changed or removed, by anyone using the application role.
CREATE FUNCTION cp.audit_record_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'Control Plane audit records are append-only' USING ERRCODE = 'check_violation';
END;
$$;
CREATE TRIGGER audit_record_immutable BEFORE UPDATE OR DELETE ON cp.audit_record
  FOR EACH ROW EXECUTE FUNCTION cp.audit_record_immutable();

GRANT SELECT, INSERT, UPDATE ON cp.operator_grant, cp.customer_organization, cp.property_registration TO hos_cp_app;
GRANT SELECT, INSERT ON cp.provisioning_request, cp.audit_record TO hos_cp_app;
GRANT SELECT, UPDATE ON cp.audit_head TO hos_cp_app;
