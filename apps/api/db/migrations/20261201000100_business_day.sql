-- Business day (TQ-04, decided by the founder 2026-12-01: option B). A property trades on a business date
-- that the hotel advances itself by closing the day (night audit); it may lag the calendar date and is never
-- derived from the clock once a property has a business-day record (tenancy specification E-14, E-43).
-- A property with no record yet trades on its calendar date, so existing properties keep working until their
-- first day close. One row per business date; at most one is open.
CREATE TABLE app.fd_business_day (
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  business_date    date        NOT NULL,
  status           text        NOT NULL CHECK (status IN ('open', 'closed')),
  opened_at        timestamptz NOT NULL,
  closed_at        timestamptz,
  closed_by        uuid,
  -- E-43 provenance of the date: the IANA zone and the time-zone database used when the day was opened.
  time_zone        text        NOT NULL,
  tzdb_version     text        NOT NULL,
  -- Figures as at the close, written once after the close (never changed afterwards).
  summary          jsonb,
  version          bigint      NOT NULL DEFAULT 1,
  PRIMARY KEY (organization_id, property_id, business_date),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id),
  CHECK ((status = 'open') = (closed_at IS NULL))
);
CREATE UNIQUE INDEX fd_business_day_open_idx
  ON app.fd_business_day (organization_id, property_id) WHERE status = 'open';
CREATE INDEX fd_business_day_opened_idx
  ON app.fd_business_day (organization_id, property_id, opened_at);
CALL hos_migration.enable_tenant_rls('app.fd_business_day', 'property');
GRANT SELECT, INSERT, UPDATE ON app.fd_business_day TO hos_app;

-- M9 payments are reported on the business date the payment happened on (stamped by M5 on its event).
ALTER TABLE app.rpt_payment_event ADD COLUMN business_date date;

-- Idempotency of the day close (a retried close does not advance the date twice).
CREATE TABLE app.fd_idempotency_key (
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
CREATE INDEX fd_idempotency_key_expiry_idx ON app.fd_idempotency_key (organization_id, expires_at);
CALL hos_migration.enable_tenant_rls('app.fd_idempotency_key', 'organization');
GRANT SELECT, INSERT, UPDATE ON app.fd_idempotency_key TO hos_app;
GRANT DELETE ON app.fd_idempotency_key TO hos_worker;
