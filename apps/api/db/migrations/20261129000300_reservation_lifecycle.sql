-- B2 Reservations Engine (module map B2, §6.1; MM-03, MM-04; specification draft
-- docs/drafts/SPEC_B2_RESERVATIONS.md). B2 owns the reservation lifecycle and runs it as recoverable
-- local steps: it never shares a transaction with B1. A reservation is confirmed only after B1 has
-- committed its hold. Guests (B3), room types and rooms (B1) are referenced by ID, not by foreign key.

CREATE TABLE app.res_reservation (
  id                     uuid          PRIMARY KEY,
  organization_id        uuid          NOT NULL,
  property_id            uuid          NOT NULL,
  confirmation_code      text          NOT NULL CHECK (confirmation_code ~ '^[A-HJ-NP-Z2-9]{8}$'),
  guest_id               uuid          NOT NULL,
  status                 text          NOT NULL CHECK (status IN
                           ('pending', 'confirmed', 'in_house', 'checked_out', 'cancelled', 'no_show', 'failed', 'requires_review')),
  source                 text          NOT NULL CHECK (source IN ('walk_in', 'phone', 'email', 'direct')),
  arrival                date          NOT NULL,
  departure              date          NOT NULL,
  adults                 integer       NOT NULL CHECK (adults BETWEEN 1 AND 50),
  children               integer       NOT NULL DEFAULT 0 CHECK (children BETWEEN 0 AND 50),
  room_type_id           uuid          NOT NULL,
  rate_plan_id           uuid          NOT NULL,
  currency               text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  nightly_rates          jsonb         NOT NULL CHECK (jsonb_typeof(nightly_rates) = 'object'),
  total_amount           numeric(38,4) NOT NULL CHECK (total_amount >= 0),
  assigned_room_id       uuid,
  notes                  text          CHECK (length(notes) <= 2000),
  -- §6.1 process state: the step to resume, the current hold, and pending inventory cleanup.
  process_step           text          NOT NULL CHECK (process_step IN ('hold', 'commit', 'done')),
  hold_attempt           integer       NOT NULL DEFAULT 1 CHECK (hold_attempt BETWEEN 1 AND 20),
  hold_id                uuid          NOT NULL,
  stale_hold_id          uuid,
  hold_cleanup           text          CHECK (hold_cleanup IN ('release', 'return')),
  failure_reason         text          CHECK (failure_reason IN ('no_availability', 'hold_expired', 'room_type_inactive', 'not_bookable')),
  request_fingerprint    bytea         NOT NULL CHECK (length(request_fingerprint) = 32),
  checked_in_at          timestamptz,
  checked_out_at         timestamptz,
  version                bigint        NOT NULL DEFAULT 1,
  created_at             timestamptz   NOT NULL DEFAULT now(),
  created_by             uuid          NOT NULL,
  updated_at             timestamptz   NOT NULL DEFAULT now(),
  updated_by             uuid          NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, property_id, id),
  UNIQUE (organization_id, property_id, confirmation_code),
  CHECK (departure > arrival AND departure - arrival <= 90),
  CHECK (status <> 'in_house' OR (assigned_room_id IS NOT NULL AND checked_in_at IS NOT NULL)),
  CHECK (status <> 'checked_out' OR checked_out_at IS NOT NULL),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE INDEX res_reservation_arrival_idx ON app.res_reservation (organization_id, property_id, arrival);
CREATE INDEX res_reservation_departure_idx ON app.res_reservation (organization_id, property_id, departure);
CREATE INDEX res_reservation_guest_idx ON app.res_reservation (organization_id, guest_id);
-- Recovery job: pending reservations and pending inventory cleanup across tenants (B-13 exception).
CREATE INDEX res_reservation_recovery_idx ON app.res_reservation (updated_at)
  WHERE status = 'pending' OR hold_cleanup IS NOT NULL OR stale_hold_id IS NOT NULL;
CALL hos_migration.enable_tenant_rls('app.res_reservation', 'property');
GRANT SELECT, INSERT, UPDATE ON app.res_reservation TO hos_app;
CREATE POLICY relay_access ON app.res_reservation AS PERMISSIVE FOR ALL TO hos_relay USING (true) WITH CHECK (false);
GRANT SELECT (id, organization_id, property_id, status, hold_cleanup, stale_hold_id, updated_at)
  ON app.res_reservation TO hos_relay;

CREATE TABLE app.res_reservation_history (
  organization_id uuid NOT NULL, property_id uuid NOT NULL, entity_id uuid NOT NULL, version bigint NOT NULL,
  recorded_at timestamptz NOT NULL, correlation_id uuid NOT NULL, actor_id uuid NOT NULL,
  guest_id uuid NOT NULL, status text NOT NULL, arrival date NOT NULL, departure date NOT NULL,
  adults integer NOT NULL, children integer NOT NULL, room_type_id uuid NOT NULL, rate_plan_id uuid NOT NULL,
  total_amount numeric(38,4) NOT NULL, assigned_room_id uuid, notes text, hold_id uuid NOT NULL,
  erased_at timestamptz,
  erasure_reason text CHECK (erasure_reason IN ('retention_expired', 'data_subject_request', 'legal_order')),
  erasure_reference uuid,
  PRIMARY KEY (organization_id, entity_id, version)
);
CALL hos_migration.enable_history_rls('app.res_reservation_history', 'property', false, ARRAY['notes']);
GRANT SELECT ON app.res_reservation_history TO hos_app;
GRANT INSERT ON app.res_reservation_history TO hos_history_writer;
GRANT SELECT (organization_id, entity_id, erased_at), UPDATE (notes, erased_at, erasure_reason, erasure_reference)
  ON app.res_reservation_history TO hos_history_eraser;
CREATE POLICY monitor_read ON app.res_reservation_history AS PERMISSIVE FOR SELECT TO hos_monitor USING (true);
GRANT SELECT (organization_id, entity_id, version, recorded_at) ON app.res_reservation_history TO hos_monitor;

SET ROLE hos_history_writer;          -- C-19
CREATE FUNCTION kernel.res_reservation_capture_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO app.res_reservation_history
    (organization_id, property_id, entity_id, version, recorded_at, correlation_id, actor_id,
     guest_id, status, arrival, departure, adults, children, room_type_id, rate_plan_id, total_amount,
     assigned_room_id, notes, hold_id)
  VALUES
    (NEW.organization_id, NEW.property_id, NEW.id, NEW.version, now(),
     current_setting('hos.correlation_id')::uuid, current_setting('hos.actor_id')::uuid,
     NEW.guest_id, NEW.status, NEW.arrival, NEW.departure, NEW.adults, NEW.children, NEW.room_type_id,
     NEW.rate_plan_id, NEW.total_amount, NEW.assigned_room_id, NEW.notes, NEW.hold_id);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION kernel.res_reservation_capture_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.res_reservation_capture_version() TO hos_owner;
SET ROLE hos_history_eraser;
CREATE FUNCTION kernel.res_reservation_erase_history(p_entity_id uuid, p_reason text, p_reference uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_count integer;
BEGIN
  UPDATE app.res_reservation_history AS h
     SET notes = NULL, erased_at = now(), erasure_reason = p_reason, erasure_reference = p_reference
   WHERE h.entity_id = p_entity_id AND h.erased_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION kernel.res_reservation_erase_history(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.res_reservation_erase_history(uuid, text, uuid) TO hos_worker;
SET ROLE hos_owner;
CREATE TRIGGER capture_version AFTER INSERT OR UPDATE ON app.res_reservation
  FOR EACH ROW EXECUTE FUNCTION kernel.res_reservation_capture_version();

-- Room assignment (MM-04): one row per room and night. The primary key makes two active
-- reservations holding the same room on the same night impossible, under any concurrency.
CREATE TABLE app.res_room_night (
  organization_id  uuid NOT NULL,
  property_id      uuid NOT NULL,
  room_id          uuid NOT NULL,
  stay_date        date NOT NULL,
  reservation_id   uuid NOT NULL,
  PRIMARY KEY (organization_id, property_id, room_id, stay_date),
  FOREIGN KEY (organization_id, property_id, reservation_id) REFERENCES app.res_reservation (organization_id, property_id, id)
);
CREATE INDEX res_room_night_reservation_idx ON app.res_room_night (organization_id, property_id, reservation_id);
CALL hos_migration.enable_tenant_rls('app.res_room_night', 'property');
GRANT SELECT, INSERT, DELETE ON app.res_room_night TO hos_app;

CREATE TABLE app.res_idempotency_key (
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
CREATE INDEX res_idempotency_key_expiry_idx ON app.res_idempotency_key (organization_id, expires_at);
CALL hos_migration.enable_tenant_rls('app.res_idempotency_key', 'organization');
GRANT SELECT, INSERT, UPDATE ON app.res_idempotency_key TO hos_app;
GRANT DELETE ON app.res_idempotency_key TO hos_worker;
