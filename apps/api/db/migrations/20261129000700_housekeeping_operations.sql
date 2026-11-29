-- O2 Housekeeping Management (module map O2; MM-05: O2 owns room housekeeping status). Rooms (B1)
-- and reservations (B2) are referenced by ID, not by foreign key. Maintenance blocks are O3's.

-- Housekeeping status per room; a room without a row has never been touched by housekeeping and
-- reads as 'clean' (initial state of a newly set-up room).
CREATE TABLE app.hk_room_status (
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  room_id          uuid        NOT NULL,
  status           text        NOT NULL CHECK (status IN ('dirty', 'clean', 'inspected')),
  version          bigint      NOT NULL DEFAULT 1,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  PRIMARY KEY (organization_id, property_id, room_id),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CALL hos_migration.enable_tenant_rls('app.hk_room_status', 'property');
GRANT SELECT, INSERT, UPDATE ON app.hk_room_status TO hos_app;

-- Tasks: generated from reservation events (checkout), for in-house rooms (stayover) or manually
-- (deep clean). Lifecycle: open -> in_progress -> completed -> inspected; an inspection can send a
-- completed task back to open. Cancelled tasks are kept.
CREATE TABLE app.hk_task (
  id               uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  room_id          uuid        NOT NULL,
  kind             text        NOT NULL CHECK (kind IN ('checkout', 'stayover', 'deep_clean')),
  business_date    date        NOT NULL,
  reservation_id   uuid,
  status           text        NOT NULL CHECK (status IN ('open', 'in_progress', 'completed', 'inspected', 'cancelled')),
  assigned_to      uuid,
  notes            text        CHECK (length(notes) <= 1000),
  started_at       timestamptz,
  completed_at     timestamptz,
  inspected_at     timestamptz,
  inspected_by     uuid,
  version          bigint      NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid        NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  UNIQUE (organization_id, id),
  CHECK (status NOT IN ('completed', 'inspected') OR completed_at IS NOT NULL),
  CHECK (status <> 'inspected' OR inspected_at IS NOT NULL),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE INDEX hk_task_board_idx ON app.hk_task (organization_id, property_id, business_date, status);
CREATE INDEX hk_task_assignee_idx ON app.hk_task (organization_id, assigned_to, status);
-- At most one live task of a kind per room and day (idempotent generation).
CREATE UNIQUE INDEX hk_task_unique_live_idx ON app.hk_task (organization_id, property_id, room_id, kind, business_date)
  WHERE status <> 'cancelled';
CALL hos_migration.enable_tenant_rls('app.hk_task', 'property');
GRANT SELECT, INSERT, UPDATE ON app.hk_task TO hos_app;

CREATE TABLE app.hk_task_history (
  organization_id uuid NOT NULL, property_id uuid NOT NULL, entity_id uuid NOT NULL, version bigint NOT NULL,
  recorded_at timestamptz NOT NULL, correlation_id uuid NOT NULL, actor_id uuid NOT NULL,
  room_id uuid NOT NULL, kind text NOT NULL, status text NOT NULL, assigned_to uuid, notes text,
  erased_at timestamptz,
  erasure_reason text CHECK (erasure_reason IN ('retention_expired', 'data_subject_request', 'legal_order')),
  erasure_reference uuid,
  PRIMARY KEY (organization_id, entity_id, version)
);
CALL hos_migration.enable_history_rls('app.hk_task_history', 'property', false, '{}');
GRANT SELECT ON app.hk_task_history TO hos_app;
GRANT INSERT ON app.hk_task_history TO hos_history_writer;
CREATE POLICY monitor_read ON app.hk_task_history AS PERMISSIVE FOR SELECT TO hos_monitor USING (true);
GRANT SELECT (organization_id, entity_id, version, recorded_at) ON app.hk_task_history TO hos_monitor;

SET ROLE hos_history_writer;          -- C-19
CREATE FUNCTION kernel.hk_task_capture_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO app.hk_task_history
    (organization_id, property_id, entity_id, version, recorded_at, correlation_id, actor_id,
     room_id, kind, status, assigned_to, notes)
  VALUES
    (NEW.organization_id, NEW.property_id, NEW.id, NEW.version, now(),
     current_setting('hos.correlation_id')::uuid, current_setting('hos.actor_id')::uuid,
     NEW.room_id, NEW.kind, NEW.status, NEW.assigned_to, NEW.notes);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION kernel.hk_task_capture_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.hk_task_capture_version() TO hos_owner;
SET ROLE hos_owner;
CREATE TRIGGER capture_version AFTER INSERT OR UPDATE ON app.hk_task
  FOR EACH ROW EXECUTE FUNCTION kernel.hk_task_capture_version();

-- Lost and found (module map O2).
CREATE TABLE app.hk_lost_item (
  id               uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  room_id          uuid,
  location         text        CHECK (length(location) <= 100),
  description      text        NOT NULL CHECK (length(description) BETWEEN 1 AND 500),
  status           text        NOT NULL CHECK (status IN ('stored', 'returned', 'disposed')),
  outcome_note     text        CHECK (length(outcome_note) <= 500),
  found_at         timestamptz NOT NULL DEFAULT now(),
  version          bigint      NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid        NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  UNIQUE (organization_id, id),
  CHECK (status = 'stored' OR outcome_note IS NOT NULL),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE INDEX hk_lost_item_property_idx ON app.hk_lost_item (organization_id, property_id, status, found_at);
CALL hos_migration.enable_tenant_rls('app.hk_lost_item', 'property');
GRANT SELECT, INSERT, UPDATE ON app.hk_lost_item TO hos_app;

CREATE TABLE app.hk_idempotency_key (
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
CREATE INDEX hk_idempotency_key_expiry_idx ON app.hk_idempotency_key (organization_id, expires_at);
CALL hos_migration.enable_tenant_rls('app.hk_idempotency_key', 'organization');
GRANT SELECT, INSERT, UPDATE ON app.hk_idempotency_key TO hos_app;
GRANT DELETE ON app.hk_idempotency_key TO hos_worker;
