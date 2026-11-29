-- M9 Reports & Analytics (module map M9; MM-10: reporting is never a source of truth). Every table
-- below is either a read model built from other modules' events (idempotent by the source event or
-- entity, so redelivery never double counts) or M9's own saved report definitions. Source modules
-- own the business facts; nothing here is referenced by them.

-- B2 stays: one row per reservation, replaced only by a newer version of the same reservation.
CREATE TABLE app.rpt_stay (
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  reservation_id   uuid        NOT NULL,
  guest_id         uuid        NOT NULL,
  arrival          date        NOT NULL,
  departure        date        NOT NULL,
  status           text        NOT NULL,
  room_id          uuid,
  checked_out_on   date,
  source_version   bigint      NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, reservation_id),
  CHECK (departure >= arrival),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE INDEX rpt_stay_dates_idx ON app.rpt_stay (organization_id, property_id, arrival, departure);
CALL hos_migration.enable_tenant_rls('app.rpt_stay', 'property');
GRANT SELECT, INSERT, UPDATE ON app.rpt_stay TO hos_app;

-- F1 postings that count as revenue (room charges, other charges, allowances and their reversals),
-- one row per posting. Bucket: room | charge | allowance. Amounts are signed as F1 posts them.
CREATE TABLE app.rpt_posting (
  organization_id  uuid          NOT NULL,
  property_id      uuid          NOT NULL,
  posting_id       uuid          NOT NULL,
  business_date    date          NOT NULL,
  bucket           text          NOT NULL CHECK (bucket IN ('room', 'charge', 'allowance')),
  amount           numeric(38,4) NOT NULL,
  currency         char(3)       NOT NULL,
  recorded_at      timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, posting_id),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE INDEX rpt_posting_day_idx ON app.rpt_posting (organization_id, property_id, business_date);
CALL hos_migration.enable_tenant_rls('app.rpt_posting', 'property');
GRANT SELECT, INSERT ON app.rpt_posting TO hos_app;

-- M5 captured payments and refunds, one row per source event; days are cut at report time in the
-- property's time zone.
CREATE TABLE app.rpt_payment_event (
  organization_id  uuid          NOT NULL,
  property_id      uuid          NOT NULL,
  event_id         uuid          NOT NULL,
  occurred_at      timestamptz   NOT NULL,
  kind             text          NOT NULL CHECK (kind IN ('captured', 'refunded')),
  method           text          NOT NULL,
  amount           numeric(38,4) NOT NULL CHECK (amount >= 0),
  currency         char(3)       NOT NULL,
  PRIMARY KEY (organization_id, event_id),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE INDEX rpt_payment_event_idx ON app.rpt_payment_event (organization_id, property_id, occurred_at);
CALL hos_migration.enable_tenant_rls('app.rpt_payment_event', 'property');
GRANT SELECT, INSERT ON app.rpt_payment_event TO hos_app;

-- O2 completed tasks and inspections.
CREATE TABLE app.rpt_hk_event (
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  event_id         uuid        NOT NULL,
  occurred_at      timestamptz NOT NULL,
  kind             text        NOT NULL CHECK (kind IN ('task_completed', 'inspection_approved', 'inspection_rejected')),
  task_kind        text,
  PRIMARY KEY (organization_id, event_id),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE INDEX rpt_hk_event_idx ON app.rpt_hk_event (organization_id, property_id, occurred_at);
CALL hos_migration.enable_tenant_rls('app.rpt_hk_event', 'property');
GRANT SELECT, INSERT ON app.rpt_hk_event TO hos_app;

-- B3 new guest profiles (organization-wide profiles; counted in the property that created them,
-- when the event names one). The event carries no personal data.
CREATE TABLE app.rpt_guest_event (
  organization_id  uuid        NOT NULL,
  property_id      uuid,
  event_id         uuid        NOT NULL,
  occurred_at      timestamptz NOT NULL,
  PRIMARY KEY (organization_id, event_id)
);
CREATE INDEX rpt_guest_event_idx ON app.rpt_guest_event (organization_id, occurred_at);
CALL hos_migration.enable_tenant_rls('app.rpt_guest_event', 'organization');
GRANT SELECT, INSERT ON app.rpt_guest_event TO hos_app;

-- Saved (custom) report definitions: which standard report, over which period, for one property.
CREATE TABLE app.rpt_definition (
  id               uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  name             text        NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  report           text        NOT NULL CHECK (report IN ('occupancy', 'revenue', 'payments', 'housekeeping', 'guests')),
  period_days      integer     NOT NULL CHECK (period_days BETWEEN 1 AND 366),
  period_end       text        NOT NULL CHECK (period_end IN ('today', 'yesterday')),
  archived_at      timestamptz,
  version          bigint      NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid        NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid        NOT NULL,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE UNIQUE INDEX rpt_definition_name_idx ON app.rpt_definition (organization_id, property_id, lower(name))
  WHERE archived_at IS NULL;
CALL hos_migration.enable_tenant_rls('app.rpt_definition', 'property');
GRANT SELECT, INSERT, UPDATE ON app.rpt_definition TO hos_app;

CREATE TABLE app.rpt_idempotency_key (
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
CREATE INDEX rpt_idempotency_key_expiry_idx ON app.rpt_idempotency_key (organization_id, expires_at);
CALL hos_migration.enable_tenant_rls('app.rpt_idempotency_key', 'organization');
GRANT SELECT, INSERT, UPDATE ON app.rpt_idempotency_key TO hos_app;
GRANT DELETE ON app.rpt_idempotency_key TO hos_worker;
