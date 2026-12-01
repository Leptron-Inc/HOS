-- B3 CRM & Guest Profile (module map B3; Q-06 answered: B3 holds the authoritative consent record;
-- specification draft docs/drafts/SPEC_B3_GUEST_PROFILES.md). Guests are organization-scoped: a guest
-- may stay at any property of the organization. Personal columns are erasable in history (E-36).

CREATE TABLE app.crm_guest (
  id               uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL REFERENCES app.tenant_organization (id),
  given_name       text        CHECK (length(given_name) BETWEEN 1 AND 100),
  family_name      text        CHECK (length(family_name) BETWEEN 1 AND 100),
  email            text        CHECK (length(email) BETWEEN 3 AND 254),
  phone            text        CHECK (phone ~ '^\+[1-9][0-9]{6,14}$'),
  nationality      text        CHECK (nationality ~ '^[A-Z]{2}$'),
  date_of_birth    date,
  language         text        CHECK (length(language) BETWEEN 2 AND 35),
  notes            text        CHECK (length(notes) <= 2000),
  preferences      jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(preferences) = 'object'),
  status           text        NOT NULL CHECK (status IN ('active', 'inactive', 'merged', 'erased')),
  merged_into      uuid,
  erased_at        timestamptz,
  version          bigint      NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid        NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  UNIQUE (organization_id, id),
  CHECK ((status = 'merged') = (merged_into IS NOT NULL)),
  CHECK ((status = 'erased') = (erased_at IS NOT NULL)),
  CHECK (status = 'erased' OR (given_name IS NOT NULL AND family_name IS NOT NULL)),
  FOREIGN KEY (organization_id, merged_into) REFERENCES app.crm_guest (organization_id, id)
);
CREATE INDEX crm_guest_merged_into_idx ON app.crm_guest (organization_id, merged_into);
CREATE INDEX crm_guest_name_idx ON app.crm_guest (organization_id, lower(family_name), lower(given_name));
CREATE INDEX crm_guest_email_idx ON app.crm_guest (organization_id, lower(email)) WHERE email IS NOT NULL;
CREATE INDEX crm_guest_phone_idx ON app.crm_guest (organization_id, phone) WHERE phone IS NOT NULL;
CALL hos_migration.enable_tenant_rls('app.crm_guest', 'organization');
GRANT SELECT, INSERT, UPDATE ON app.crm_guest TO hos_app;

CREATE TABLE app.crm_guest_history (
  organization_id uuid NOT NULL, entity_id uuid NOT NULL, version bigint NOT NULL,
  recorded_at timestamptz NOT NULL, correlation_id uuid NOT NULL, actor_id uuid NOT NULL,
  given_name text, family_name text, email text, phone text, nationality text, date_of_birth date,
  language text, notes text, preferences jsonb,
  status text NOT NULL, merged_into uuid,
  erased_at timestamptz,
  erasure_reason text CHECK (erasure_reason IN ('retention_expired', 'data_subject_request', 'legal_order')),
  erasure_reference uuid,
  PRIMARY KEY (organization_id, entity_id, version)
);
CALL hos_migration.enable_history_rls('app.crm_guest_history', 'organization', false,
  ARRAY['given_name', 'family_name', 'email', 'phone', 'nationality', 'date_of_birth', 'language', 'notes', 'preferences']);
GRANT SELECT ON app.crm_guest_history TO hos_app;
GRANT INSERT ON app.crm_guest_history TO hos_history_writer;
GRANT SELECT (organization_id, entity_id, erased_at),
      UPDATE (given_name, family_name, email, phone, nationality, date_of_birth, language, notes, preferences,
              erased_at, erasure_reason, erasure_reference)
  ON app.crm_guest_history TO hos_history_eraser;
CREATE POLICY monitor_read ON app.crm_guest_history AS PERMISSIVE FOR SELECT TO hos_monitor USING (true);
GRANT SELECT (organization_id, entity_id, version, recorded_at) ON app.crm_guest_history TO hos_monitor;

SET ROLE hos_history_writer;          -- C-19
CREATE FUNCTION kernel.crm_guest_capture_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO app.crm_guest_history
    (organization_id, entity_id, version, recorded_at, correlation_id, actor_id,
     given_name, family_name, email, phone, nationality, date_of_birth, language, notes, preferences,
     status, merged_into)
  VALUES
    (NEW.organization_id, NEW.id, NEW.version, now(),
     current_setting('hos.correlation_id')::uuid, current_setting('hos.actor_id')::uuid,
     NEW.given_name, NEW.family_name, NEW.email, NEW.phone, NEW.nationality, NEW.date_of_birth,
     NEW.language, NEW.notes, NEW.preferences, NEW.status, NEW.merged_into);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION kernel.crm_guest_capture_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.crm_guest_capture_version() TO hos_owner;
SET ROLE hos_history_eraser;
CREATE FUNCTION kernel.crm_guest_erase_history(p_entity_id uuid, p_reason text, p_reference uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_count integer;
BEGIN
  UPDATE app.crm_guest_history AS h
     SET given_name = NULL, family_name = NULL, email = NULL, phone = NULL, nationality = NULL,
         date_of_birth = NULL, language = NULL, notes = NULL, preferences = NULL,
         erased_at = now(), erasure_reason = p_reason, erasure_reference = p_reference
   WHERE h.entity_id = p_entity_id AND h.erased_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION kernel.crm_guest_erase_history(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.crm_guest_erase_history(uuid, text, uuid) TO hos_worker;
SET ROLE hos_owner;
CREATE TRIGGER capture_version AFTER INSERT OR UPDATE ON app.crm_guest
  FOR EACH ROW EXECUTE FUNCTION kernel.crm_guest_capture_version();

-- Consent (Q-06): append-only evidence of what the guest permitted, per purpose and channel.
-- The current value is the latest record. Records are kept on erasure (proof of consent).
CREATE TABLE app.crm_consent (
  id                  uuid        PRIMARY KEY,
  organization_id     uuid        NOT NULL,
  guest_id            uuid        NOT NULL,
  purpose             text        NOT NULL CHECK (purpose IN ('service_messages', 'marketing')),
  channel             text        NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp', 'push', 'voice')),
  status              text        NOT NULL CHECK (status IN ('granted', 'withdrawn')),
  source              text        NOT NULL CHECK (source IN ('staff', 'guest', 'import')),
  jurisdiction_basis  text        CHECK (length(jurisdiction_basis) <= 200),
  recorded_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_by         uuid        NOT NULL,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, guest_id) REFERENCES app.crm_guest (organization_id, id)
);
CREATE INDEX crm_consent_guest_idx ON app.crm_consent (organization_id, guest_id, purpose, channel, recorded_at);
CALL hos_migration.enable_tenant_rls('app.crm_consent', 'organization');
GRANT SELECT, INSERT ON app.crm_consent TO hos_app;

-- Stay history: a read copy built from B2's reservation events (module map B3 "Consumes").
CREATE TABLE app.crm_guest_stay (
  organization_id  uuid        NOT NULL,
  reservation_id   uuid        NOT NULL,
  guest_id         uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  arrival          date        NOT NULL,
  departure        date        NOT NULL,
  status           text        NOT NULL CHECK (length(status) BETWEEN 1 AND 32),
  version          bigint      NOT NULL DEFAULT 1,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  PRIMARY KEY (organization_id, reservation_id),
  FOREIGN KEY (organization_id, guest_id) REFERENCES app.crm_guest (organization_id, id)
);
CREATE INDEX crm_guest_stay_guest_idx ON app.crm_guest_stay (organization_id, guest_id, arrival);
CALL hos_migration.enable_tenant_rls('app.crm_guest_stay', 'organization');
GRANT SELECT, INSERT, UPDATE ON app.crm_guest_stay TO hos_app;

-- Merges (Q-07 default: staff-initiated, recorded, never automatic). Append-only.
CREATE TABLE app.crm_guest_merge (
  id               uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL,
  survivor_id      uuid        NOT NULL,
  merged_id        uuid        NOT NULL,
  reason           text        NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  merged_at        timestamptz NOT NULL DEFAULT now(),
  merged_by        uuid        NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, merged_id),
  CHECK (survivor_id <> merged_id),
  FOREIGN KEY (organization_id, survivor_id) REFERENCES app.crm_guest (organization_id, id),
  FOREIGN KEY (organization_id, merged_id) REFERENCES app.crm_guest (organization_id, id)
);
CREATE INDEX crm_guest_merge_survivor_idx ON app.crm_guest_merge (organization_id, survivor_id);
CALL hos_migration.enable_tenant_rls('app.crm_guest_merge', 'organization');
GRANT SELECT, INSERT ON app.crm_guest_merge TO hos_app;

CREATE TABLE app.crm_idempotency_key (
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
CREATE INDEX crm_idempotency_key_expiry_idx ON app.crm_idempotency_key (organization_id, expires_at);
CALL hos_migration.enable_tenant_rls('app.crm_idempotency_key', 'organization');
GRANT SELECT, INSERT, UPDATE ON app.crm_idempotency_key TO hos_app;
GRANT DELETE ON app.crm_idempotency_key TO hos_worker;

-- Data-subject requests may now name a guest (P7 participant: B3).
ALTER TABLE app.sec_data_request DROP CONSTRAINT sec_data_request_subject_type_check;
ALTER TABLE app.sec_data_request ADD CONSTRAINT sec_data_request_subject_type_check
  CHECK (subject_type IN ('user', 'guest'));
