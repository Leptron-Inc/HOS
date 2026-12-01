-- F1 Folio Management (module map F1; specification draft docs/drafts/SPEC_F1_FOLIOS.md). Folios are
-- per reservation in this release (Q-28 default) and in the reservation's currency (U-014: no
-- conversion). Postings are append-only: corrected by reversal, never edited or deleted (module map).
-- Taxes are not calculated until F6 exists; payments arrive from M5 by reference (Tier 3).

CREATE TABLE app.fol_folio (
  id               uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  reservation_id   uuid        NOT NULL,
  guest_id         uuid        NOT NULL,
  currency         text        NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status           text        NOT NULL CHECK (status IN ('open', 'closed')),
  closed_at        timestamptz,
  version          bigint      NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid        NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, property_id, id),
  UNIQUE (organization_id, property_id, reservation_id),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CALL hos_migration.enable_tenant_rls('app.fol_folio', 'property');
GRANT SELECT, INSERT, UPDATE ON app.fol_folio TO hos_app;

CREATE TABLE app.fol_folio_history (
  organization_id uuid NOT NULL, property_id uuid NOT NULL, entity_id uuid NOT NULL, version bigint NOT NULL,
  recorded_at timestamptz NOT NULL, correlation_id uuid NOT NULL, actor_id uuid NOT NULL,
  reservation_id uuid NOT NULL, guest_id uuid NOT NULL, currency text NOT NULL, status text NOT NULL,
  erased_at timestamptz,
  erasure_reason text CHECK (erasure_reason IN ('retention_expired', 'data_subject_request', 'legal_order')),
  erasure_reference uuid,
  PRIMARY KEY (organization_id, entity_id, version)
);
CALL hos_migration.enable_history_rls('app.fol_folio_history', 'property', false, '{}');
GRANT SELECT ON app.fol_folio_history TO hos_app;
GRANT INSERT ON app.fol_folio_history TO hos_history_writer;
CREATE POLICY monitor_read ON app.fol_folio_history AS PERMISSIVE FOR SELECT TO hos_monitor USING (true);
GRANT SELECT (organization_id, entity_id, version, recorded_at) ON app.fol_folio_history TO hos_monitor;

SET ROLE hos_history_writer;          -- C-19
CREATE FUNCTION kernel.fol_folio_capture_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO app.fol_folio_history
    (organization_id, property_id, entity_id, version, recorded_at, correlation_id, actor_id,
     reservation_id, guest_id, currency, status)
  VALUES
    (NEW.organization_id, NEW.property_id, NEW.id, NEW.version, now(),
     current_setting('hos.correlation_id')::uuid, current_setting('hos.actor_id')::uuid,
     NEW.reservation_id, NEW.guest_id, NEW.currency, NEW.status);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION kernel.fol_folio_capture_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.fol_folio_capture_version() TO hos_owner;
SET ROLE hos_owner;
CREATE TRIGGER capture_version AFTER INSERT OR UPDATE ON app.fol_folio
  FOR EACH ROW EXECUTE FUNCTION kernel.fol_folio_capture_version();

-- Postings: append-only (C-04: no UPDATE or DELETE for any runtime role). Amounts are signed:
-- charges positive, allowances and reversals of charges negative. A posting is corrected or moved
-- at most once (the unique reference below), and automatic postings are idempotent by source.
CREATE TABLE app.fol_posting (
  id                 uuid          PRIMARY KEY,
  organization_id    uuid          NOT NULL,
  property_id        uuid          NOT NULL,
  folio_id           uuid          NOT NULL,
  kind               text          NOT NULL CHECK (kind IN ('room_charge', 'charge', 'allowance', 'reversal', 'transfer_out', 'transfer_in')),
  description        text          NOT NULL CHECK (length(description) BETWEEN 1 AND 200),
  amount             numeric(38,4) NOT NULL CHECK (amount <> 0),
  currency           text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  business_date      date          NOT NULL,
  source             text          NOT NULL CHECK (source IN ('automatic', 'manual')),
  source_ref         text          CHECK (length(source_ref) BETWEEN 1 AND 200),
  corrects_posting_id uuid,
  transfer_group_id  uuid,
  reason             text          CHECK (length(reason) <= 500),
  tax_status         text          NOT NULL DEFAULT 'not_calculated' CHECK (tax_status IN ('not_calculated')),
  created_at         timestamptz   NOT NULL DEFAULT now(),
  created_by         uuid          NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, property_id, id),
  UNIQUE (organization_id, folio_id, source_ref),
  UNIQUE (organization_id, corrects_posting_id),
  CHECK ((kind IN ('reversal', 'transfer_out')) = (corrects_posting_id IS NOT NULL)),
  CHECK ((kind IN ('transfer_out', 'transfer_in')) = (transfer_group_id IS NOT NULL)),
  CHECK (kind NOT IN ('reversal', 'allowance', 'transfer_out', 'transfer_in') OR reason IS NOT NULL),
  FOREIGN KEY (organization_id, property_id, folio_id) REFERENCES app.fol_folio (organization_id, property_id, id),
  FOREIGN KEY (organization_id, corrects_posting_id) REFERENCES app.fol_posting (organization_id, id)
);
CREATE INDEX fol_posting_folio_idx ON app.fol_posting (organization_id, property_id, folio_id, created_at);
CALL hos_migration.enable_tenant_rls('app.fol_posting', 'property');
GRANT SELECT, INSERT ON app.fol_posting TO hos_app;

CREATE TABLE app.fol_idempotency_key (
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
CREATE INDEX fol_idempotency_key_expiry_idx ON app.fol_idempotency_key (organization_id, expires_at);
CALL hos_migration.enable_tenant_rls('app.fol_idempotency_key', 'organization');
GRANT SELECT, INSERT, UPDATE ON app.fol_idempotency_key TO hos_app;
GRANT DELETE ON app.fol_idempotency_key TO hos_worker;
