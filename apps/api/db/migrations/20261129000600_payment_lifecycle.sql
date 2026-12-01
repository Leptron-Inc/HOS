-- M5 Payment Management (module map M5; D-011, D-022: no raw card data, provider references only;
-- specification draft docs/drafts/SPEC_M5_PAYMENTS.md). Provider-neutral: a payment names its
-- provider and the provider references; offline payments (cash, card terminal, bank transfer)
-- have no provider. Amounts are in the folio currency (U-014: no conversion).

CREATE TABLE app.pay_payment (
  id                    uuid          PRIMARY KEY,
  organization_id       uuid          NOT NULL,
  property_id           uuid          NOT NULL,
  folio_id              uuid          NOT NULL,
  reservation_id        uuid          NOT NULL,
  method                text          NOT NULL CHECK (method IN ('cash', 'card_terminal', 'bank_transfer', 'online')),
  provider              text          CHECK (provider ~ '^[a-z][a-z0-9_]{1,31}$'),
  provider_order_ref    text          CHECK (length(provider_order_ref) BETWEEN 1 AND 100),
  provider_payment_ref  text          CHECK (length(provider_payment_ref) BETWEEN 1 AND 100),
  amount                numeric(38,4) NOT NULL CHECK (amount > 0),
  currency              text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status                text          NOT NULL CHECK (status IN ('pending', 'captured', 'failed', 'cancelled')),
  refunded_amount       numeric(38,4) NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  reference             text          CHECK (length(reference) <= 100),
  failure_code          text          CHECK (failure_code ~ '^[a-z][a-z0-9_.]{0,63}$'),
  captured_at           timestamptz,
  request_fingerprint   bytea         CHECK (length(request_fingerprint) = 32),
  version               bigint        NOT NULL DEFAULT 1,
  created_at            timestamptz   NOT NULL DEFAULT now(),
  created_by            uuid          NOT NULL,
  updated_at            timestamptz   NOT NULL DEFAULT now(),
  updated_by            uuid          NOT NULL,
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, property_id, id),
  UNIQUE (organization_id, provider, provider_payment_ref),
  CHECK (refunded_amount <= amount),
  CHECK ((method = 'online') = (provider IS NOT NULL)),
  CHECK ((status = 'captured') = (captured_at IS NOT NULL)),
  CHECK (status = 'captured' OR refunded_amount = 0),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE INDEX pay_payment_folio_idx ON app.pay_payment (organization_id, property_id, folio_id);
CALL hos_migration.enable_tenant_rls('app.pay_payment', 'property');
GRANT SELECT, INSERT, UPDATE ON app.pay_payment TO hos_app;

CREATE TABLE app.pay_payment_history (
  organization_id uuid NOT NULL, property_id uuid NOT NULL, entity_id uuid NOT NULL, version bigint NOT NULL,
  recorded_at timestamptz NOT NULL, correlation_id uuid NOT NULL, actor_id uuid NOT NULL,
  method text NOT NULL, provider text, amount numeric(38,4) NOT NULL, currency text NOT NULL, status text NOT NULL,
  refunded_amount numeric(38,4) NOT NULL, reference text,
  erased_at timestamptz,
  erasure_reason text CHECK (erasure_reason IN ('retention_expired', 'data_subject_request', 'legal_order')),
  erasure_reference uuid,
  PRIMARY KEY (organization_id, entity_id, version)
);
CALL hos_migration.enable_history_rls('app.pay_payment_history', 'property', false, '{}');
GRANT SELECT ON app.pay_payment_history TO hos_app;
GRANT INSERT ON app.pay_payment_history TO hos_history_writer;
CREATE POLICY monitor_read ON app.pay_payment_history AS PERMISSIVE FOR SELECT TO hos_monitor USING (true);
GRANT SELECT (organization_id, entity_id, version, recorded_at) ON app.pay_payment_history TO hos_monitor;

SET ROLE hos_history_writer;          -- C-19
CREATE FUNCTION kernel.pay_payment_capture_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO app.pay_payment_history
    (organization_id, property_id, entity_id, version, recorded_at, correlation_id, actor_id,
     method, provider, amount, currency, status, refunded_amount, reference)
  VALUES
    (NEW.organization_id, NEW.property_id, NEW.id, NEW.version, now(),
     current_setting('hos.correlation_id')::uuid, current_setting('hos.actor_id')::uuid,
     NEW.method, NEW.provider, NEW.amount, NEW.currency, NEW.status, NEW.refunded_amount, NEW.reference);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION kernel.pay_payment_capture_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.pay_payment_capture_version() TO hos_owner;
SET ROLE hos_owner;
CREATE TRIGGER capture_version AFTER INSERT OR UPDATE ON app.pay_payment
  FOR EACH ROW EXECUTE FUNCTION kernel.pay_payment_capture_version();

-- Refunds: the payment refunded_amount is reserved in the same transaction as the refund row,
-- so concurrent refunds can never exceed the captured amount (CHECK above).
CREATE TABLE app.pay_refund (
  id                   uuid          PRIMARY KEY,
  organization_id      uuid          NOT NULL,
  property_id          uuid          NOT NULL,
  payment_id           uuid          NOT NULL,
  amount               numeric(38,4) NOT NULL CHECK (amount > 0),
  currency             text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status               text          NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  provider_refund_ref  text          CHECK (length(provider_refund_ref) BETWEEN 1 AND 100),
  reason               text          NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  failure_code         text          CHECK (failure_code ~ '^[a-z][a-z0-9_.]{0,63}$'),
  version              bigint        NOT NULL DEFAULT 1,
  created_at           timestamptz   NOT NULL DEFAULT now(),
  created_by           uuid          NOT NULL,
  updated_at           timestamptz   NOT NULL DEFAULT now(),
  updated_by           uuid          NOT NULL,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, property_id, payment_id) REFERENCES app.pay_payment (organization_id, property_id, id)
);
CREATE INDEX pay_refund_payment_idx ON app.pay_refund (organization_id, property_id, payment_id);
CALL hos_migration.enable_tenant_rls('app.pay_refund', 'property');
GRANT SELECT, INSERT, UPDATE ON app.pay_refund TO hos_app;

CREATE TABLE app.pay_refund_history (
  organization_id uuid NOT NULL, property_id uuid NOT NULL, entity_id uuid NOT NULL, version bigint NOT NULL,
  recorded_at timestamptz NOT NULL, correlation_id uuid NOT NULL, actor_id uuid NOT NULL,
  payment_id uuid NOT NULL, amount numeric(38,4) NOT NULL, status text NOT NULL, reason text,
  erased_at timestamptz,
  erasure_reason text CHECK (erasure_reason IN ('retention_expired', 'data_subject_request', 'legal_order')),
  erasure_reference uuid,
  PRIMARY KEY (organization_id, entity_id, version)
);
CALL hos_migration.enable_history_rls('app.pay_refund_history', 'property', false, '{}');
GRANT SELECT ON app.pay_refund_history TO hos_app;
GRANT INSERT ON app.pay_refund_history TO hos_history_writer;
CREATE POLICY monitor_read ON app.pay_refund_history AS PERMISSIVE FOR SELECT TO hos_monitor USING (true);
GRANT SELECT (organization_id, entity_id, version, recorded_at) ON app.pay_refund_history TO hos_monitor;

SET ROLE hos_history_writer;
CREATE FUNCTION kernel.pay_refund_capture_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO app.pay_refund_history
    (organization_id, property_id, entity_id, version, recorded_at, correlation_id, actor_id,
     payment_id, amount, status, reason)
  VALUES
    (NEW.organization_id, NEW.property_id, NEW.id, NEW.version, now(),
     current_setting('hos.correlation_id')::uuid, current_setting('hos.actor_id')::uuid,
     NEW.payment_id, NEW.amount, NEW.status, NEW.reason);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION kernel.pay_refund_capture_version() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.pay_refund_capture_version() TO hos_owner;
SET ROLE hos_owner;
CREATE TRIGGER capture_version AFTER INSERT OR UPDATE ON app.pay_refund
  FOR EACH ROW EXECUTE FUNCTION kernel.pay_refund_capture_version();

CREATE TABLE app.pay_idempotency_key (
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
CREATE INDEX pay_idempotency_key_expiry_idx ON app.pay_idempotency_key (organization_id, expires_at);
CALL hos_migration.enable_tenant_rls('app.pay_idempotency_key', 'organization');
GRANT SELECT, INSERT, UPDATE ON app.pay_idempotency_key TO hos_app;
GRANT DELETE ON app.pay_idempotency_key TO hos_worker;
