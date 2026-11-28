-- B1 Inventory & Rate Engine (module map B1, §6.1 hold state machine; specification draft
-- docs/drafts/SPEC_B1_INVENTORY_AND_RATES.md). B1 is the only place sellable inventory is reduced:
-- inv_allocation.held changes only together with a hold transition, in the same transaction.
-- Holds carry an opaque reservation reference, never reservation content (MM-03).

-- ---------------------------------------------------------------- room types (history kept)
CREATE TABLE app.inv_room_type (
  id               uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  code             text        NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,15}$'),
  name             text        NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  max_occupancy    integer     NOT NULL CHECK (max_occupancy BETWEEN 1 AND 50),
  status           text        NOT NULL CHECK (status IN ('active', 'inactive')),
  version          bigint      NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid        NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, property_id, id),
  UNIQUE (organization_id, property_id, code),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CALL hos_migration.enable_tenant_rls('app.inv_room_type', 'property');
GRANT SELECT, INSERT, UPDATE ON app.inv_room_type TO hos_app;

CREATE TABLE app.inv_room_type_history (
  organization_id uuid NOT NULL, property_id uuid NOT NULL, entity_id uuid NOT NULL, version bigint NOT NULL,
  recorded_at timestamptz NOT NULL, correlation_id uuid NOT NULL, actor_id uuid NOT NULL,
  code text NOT NULL, name text NOT NULL, max_occupancy integer NOT NULL, status text NOT NULL,
  erased_at timestamptz,
  erasure_reason text CHECK (erasure_reason IN ('retention_expired', 'data_subject_request', 'legal_order')),
  erasure_reference uuid,
  PRIMARY KEY (organization_id, entity_id, version)
);
CALL hos_migration.enable_history_rls('app.inv_room_type_history', 'property', false, '{}');
GRANT SELECT ON app.inv_room_type_history TO hos_app;
GRANT INSERT ON app.inv_room_type_history TO hos_history_writer;
CREATE POLICY monitor_read ON app.inv_room_type_history AS PERMISSIVE FOR SELECT TO hos_monitor USING (true);
GRANT SELECT (organization_id, entity_id, version, recorded_at) ON app.inv_room_type_history TO hos_monitor;

SET ROLE hos_history_writer;          -- C-19
CREATE FUNCTION kernel.inv_room_type_capture_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO app.inv_room_type_history
    (organization_id, property_id, entity_id, version, recorded_at, correlation_id, actor_id,
     code, name, max_occupancy, status)
  VALUES
    (NEW.organization_id, NEW.property_id, NEW.id, NEW.version, now(),
     current_setting('hos.correlation_id')::uuid, current_setting('hos.actor_id')::uuid,
     NEW.code, NEW.name, NEW.max_occupancy, NEW.status);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION kernel.inv_room_type_capture_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.inv_room_type_capture_version() TO hos_owner;
SET ROLE hos_owner;
CREATE TRIGGER capture_version AFTER INSERT OR UPDATE ON app.inv_room_type
  FOR EACH ROW EXECUTE FUNCTION kernel.inv_room_type_capture_version();

-- ---------------------------------------------------------------- rooms (physical identity, MM-02)
CREATE TABLE app.inv_room (
  id               uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  room_type_id     uuid        NOT NULL,
  number           text        NOT NULL CHECK (number ~ '^[A-Za-z0-9][A-Za-z0-9 ._-]{0,15}$'),
  floor            text        CHECK (length(floor) BETWEEN 1 AND 20),
  status           text        NOT NULL CHECK (status IN ('active', 'inactive')),
  version          bigint      NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid        NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, property_id, id),
  UNIQUE (organization_id, property_id, number),
  FOREIGN KEY (organization_id, property_id, room_type_id) REFERENCES app.inv_room_type (organization_id, property_id, id)
);
CREATE INDEX inv_room_type_idx ON app.inv_room (organization_id, property_id, room_type_id);
CALL hos_migration.enable_tenant_rls('app.inv_room', 'property');
GRANT SELECT, INSERT, UPDATE ON app.inv_room TO hos_app;

CREATE TABLE app.inv_room_history (
  organization_id uuid NOT NULL, property_id uuid NOT NULL, entity_id uuid NOT NULL, version bigint NOT NULL,
  recorded_at timestamptz NOT NULL, correlation_id uuid NOT NULL, actor_id uuid NOT NULL,
  room_type_id uuid NOT NULL, number text NOT NULL, floor text, status text NOT NULL,
  erased_at timestamptz,
  erasure_reason text CHECK (erasure_reason IN ('retention_expired', 'data_subject_request', 'legal_order')),
  erasure_reference uuid,
  PRIMARY KEY (organization_id, entity_id, version)
);
CALL hos_migration.enable_history_rls('app.inv_room_history', 'property', false, '{}');
GRANT SELECT ON app.inv_room_history TO hos_app;
GRANT INSERT ON app.inv_room_history TO hos_history_writer;
CREATE POLICY monitor_read ON app.inv_room_history AS PERMISSIVE FOR SELECT TO hos_monitor USING (true);
GRANT SELECT (organization_id, entity_id, version, recorded_at) ON app.inv_room_history TO hos_monitor;

SET ROLE hos_history_writer;
CREATE FUNCTION kernel.inv_room_capture_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO app.inv_room_history
    (organization_id, property_id, entity_id, version, recorded_at, correlation_id, actor_id,
     room_type_id, number, floor, status)
  VALUES
    (NEW.organization_id, NEW.property_id, NEW.id, NEW.version, now(),
     current_setting('hos.correlation_id')::uuid, current_setting('hos.actor_id')::uuid,
     NEW.room_type_id, NEW.number, NEW.floor, NEW.status);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION kernel.inv_room_capture_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.inv_room_capture_version() TO hos_owner;
SET ROLE hos_owner;
CREATE TRIGGER capture_version AFTER INSERT OR UPDATE ON app.inv_room
  FOR EACH ROW EXECUTE FUNCTION kernel.inv_room_capture_version();

-- ---------------------------------------------------------------- nightly inventory
-- One row per room type and night, created on first use. Sellable total = total_override, or the
-- number of active rooms of the type when no override is set. held = rooms in held or committed
-- holds; it changes only with a hold transition (same transaction).
CREATE TABLE app.inv_allocation (
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  room_type_id     uuid        NOT NULL,
  stay_date        date        NOT NULL,
  total_override   integer     CHECK (total_override BETWEEN 0 AND 10000),
  held             integer     NOT NULL DEFAULT 0 CHECK (held >= 0),
  version          bigint      NOT NULL DEFAULT 1,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  PRIMARY KEY (organization_id, property_id, room_type_id, stay_date),
  FOREIGN KEY (organization_id, property_id, room_type_id) REFERENCES app.inv_room_type (organization_id, property_id, id)
);
CALL hos_migration.enable_tenant_rls('app.inv_allocation', 'property');
GRANT SELECT, INSERT, UPDATE ON app.inv_allocation TO hos_app;

-- ---------------------------------------------------------------- holds (§6.1 state machine)
CREATE TABLE app.inv_hold (
  id               uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  reservation_ref  uuid        NOT NULL,
  room_type_id     uuid        NOT NULL,
  arrival          date        NOT NULL,
  departure        date        NOT NULL,
  quantity         integer     NOT NULL CHECK (quantity BETWEEN 1 AND 50),
  status           text        NOT NULL CHECK (status IN ('held', 'committed', 'released', 'expired', 'returned')),
  expires_at       timestamptz NOT NULL,
  version          bigint      NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid        NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  UNIQUE (organization_id, id),
  CHECK (departure > arrival AND departure - arrival <= 90),
  FOREIGN KEY (organization_id, property_id, room_type_id) REFERENCES app.inv_room_type (organization_id, property_id, id)
);
CREATE INDEX inv_hold_reservation_idx ON app.inv_hold (organization_id, reservation_ref);
CREATE INDEX inv_hold_room_type_idx ON app.inv_hold (organization_id, property_id, room_type_id, arrival);
-- Expiry job: due holds across tenants (CX-13; B-13 exception, listed in the manifest).
CREATE INDEX inv_hold_expiry_idx ON app.inv_hold (expires_at) WHERE status = 'held';
CALL hos_migration.enable_tenant_rls('app.inv_hold', 'property');
GRANT SELECT, INSERT, UPDATE ON app.inv_hold TO hos_app;
CREATE POLICY relay_access ON app.inv_hold AS PERMISSIVE FOR ALL TO hos_relay USING (true) WITH CHECK (false);
GRANT SELECT (id, organization_id, property_id, status, expires_at) ON app.inv_hold TO hos_relay;

-- ---------------------------------------------------------------- rate plans, rates, restrictions
CREATE TABLE app.inv_rate_plan (
  id               uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  code             text        NOT NULL CHECK (code ~ '^[A-Z0-9][A-Z0-9_-]{0,15}$'),
  name             text        NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  currency         text        NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status           text        NOT NULL CHECK (status IN ('active', 'inactive')),
  version          bigint      NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid        NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, property_id, id),
  UNIQUE (organization_id, property_id, code),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CALL hos_migration.enable_tenant_rls('app.inv_rate_plan', 'property');
GRANT SELECT, INSERT, UPDATE ON app.inv_rate_plan TO hos_app;

CREATE TABLE app.inv_rate_plan_history (
  organization_id uuid NOT NULL, property_id uuid NOT NULL, entity_id uuid NOT NULL, version bigint NOT NULL,
  recorded_at timestamptz NOT NULL, correlation_id uuid NOT NULL, actor_id uuid NOT NULL,
  code text NOT NULL, name text NOT NULL, currency text NOT NULL, status text NOT NULL,
  erased_at timestamptz,
  erasure_reason text CHECK (erasure_reason IN ('retention_expired', 'data_subject_request', 'legal_order')),
  erasure_reference uuid,
  PRIMARY KEY (organization_id, entity_id, version)
);
CALL hos_migration.enable_history_rls('app.inv_rate_plan_history', 'property', false, '{}');
GRANT SELECT ON app.inv_rate_plan_history TO hos_app;
GRANT INSERT ON app.inv_rate_plan_history TO hos_history_writer;
CREATE POLICY monitor_read ON app.inv_rate_plan_history AS PERMISSIVE FOR SELECT TO hos_monitor USING (true);
GRANT SELECT (organization_id, entity_id, version, recorded_at) ON app.inv_rate_plan_history TO hos_monitor;

SET ROLE hos_history_writer;
CREATE FUNCTION kernel.inv_rate_plan_capture_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO app.inv_rate_plan_history
    (organization_id, property_id, entity_id, version, recorded_at, correlation_id, actor_id,
     code, name, currency, status)
  VALUES
    (NEW.organization_id, NEW.property_id, NEW.id, NEW.version, now(),
     current_setting('hos.correlation_id')::uuid, current_setting('hos.actor_id')::uuid,
     NEW.code, NEW.name, NEW.currency, NEW.status);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION kernel.inv_rate_plan_capture_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.inv_rate_plan_capture_version() TO hos_owner;
SET ROLE hos_owner;
CREATE TRIGGER capture_version AFTER INSERT OR UPDATE ON app.inv_rate_plan
  FOR EACH ROW EXECUTE FUNCTION kernel.inv_rate_plan_capture_version();

-- Nightly rate per plan and room type (tax treatment undefined until F6, U-014).
CREATE TABLE app.inv_rate (
  organization_id  uuid          NOT NULL,
  property_id      uuid          NOT NULL,
  rate_plan_id     uuid          NOT NULL,
  room_type_id     uuid          NOT NULL,
  stay_date        date          NOT NULL,
  amount           numeric(38,4) NOT NULL CHECK (amount >= 0),
  version          bigint        NOT NULL DEFAULT 1,
  updated_at       timestamptz   NOT NULL DEFAULT now(),
  updated_by       uuid          NOT NULL,
  PRIMARY KEY (organization_id, property_id, rate_plan_id, room_type_id, stay_date),
  FOREIGN KEY (organization_id, property_id, rate_plan_id) REFERENCES app.inv_rate_plan (organization_id, property_id, id),
  FOREIGN KEY (organization_id, property_id, room_type_id) REFERENCES app.inv_room_type (organization_id, property_id, id)
);
CREATE INDEX inv_rate_room_type_idx ON app.inv_rate (organization_id, property_id, room_type_id, stay_date);
CALL hos_migration.enable_tenant_rls('app.inv_rate', 'property');
GRANT SELECT, INSERT, UPDATE ON app.inv_rate TO hos_app;

CREATE TABLE app.inv_restriction (
  organization_id    uuid        NOT NULL,
  property_id        uuid        NOT NULL,
  rate_plan_id       uuid        NOT NULL,
  room_type_id       uuid        NOT NULL,
  stay_date          date        NOT NULL,
  min_stay           integer     CHECK (min_stay BETWEEN 1 AND 90),
  max_stay           integer     CHECK (max_stay BETWEEN 1 AND 90),
  closed_to_arrival  boolean     NOT NULL DEFAULT false,
  stop_sell          boolean     NOT NULL DEFAULT false,
  version            bigint      NOT NULL DEFAULT 1,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         uuid        NOT NULL,
  PRIMARY KEY (organization_id, property_id, rate_plan_id, room_type_id, stay_date),
  CHECK (min_stay IS NULL OR max_stay IS NULL OR min_stay <= max_stay),
  FOREIGN KEY (organization_id, property_id, rate_plan_id) REFERENCES app.inv_rate_plan (organization_id, property_id, id),
  FOREIGN KEY (organization_id, property_id, room_type_id) REFERENCES app.inv_room_type (organization_id, property_id, id)
);
CREATE INDEX inv_restriction_room_type_idx ON app.inv_restriction (organization_id, property_id, room_type_id, stay_date);
CALL hos_migration.enable_tenant_rls('app.inv_restriction', 'property');
GRANT SELECT, INSERT, UPDATE ON app.inv_restriction TO hos_app;

-- ---------------------------------------------------------------- idempotency (E-26)
CREATE TABLE app.inv_idempotency_key (
  organization_id      uuid        NOT NULL REFERENCES app.tenant_organization (id),
  actor_id             uuid        NOT NULL,
  operation            text        NOT NULL,
  idempotency_key      text        NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 255),
  request_fingerprint  bytea       NOT NULL CHECK (length(request_fingerprint) = 32),
  response_status      smallint,
  response_headers     jsonb,
  response_body        jsonb,
  created_at           timestamptz NOT NULL,
  completed_at         timestamptz,
  expires_at           timestamptz NOT NULL,
  PRIMARY KEY (organization_id, actor_id, operation, idempotency_key),
  CHECK (expires_at > created_at)
);
CREATE INDEX inv_idempotency_key_expiry_idx ON app.inv_idempotency_key (organization_id, expires_at);
CALL hos_migration.enable_tenant_rls('app.inv_idempotency_key', 'organization');
GRANT SELECT, INSERT, UPDATE ON app.inv_idempotency_key TO hos_app;
GRANT DELETE ON app.inv_idempotency_key TO hos_worker;
