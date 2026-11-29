-- O1 Front Desk Operations (module map O1; MM-03, MM-04, MM-12). O1 orchestrates B1, B2, B3, F1 and O2
-- and owns only what no other module owns: the registration the desk completed (Q-09 default: what was
-- verified, never identity numbers or images), room moves, and recorded overrides. Reservations, rooms
-- and folios are referenced by ID, not by foreign key.

-- Q-09 default: a registration is a record of what the desk verified. Document copies, if kept, belong
-- to P5. No personal data is stored here, so the table takes no part in data-subject erasure.
CREATE TABLE app.fd_registration (
  organization_id    uuid        NOT NULL,
  property_id        uuid        NOT NULL,
  reservation_id     uuid        NOT NULL,
  id_document_type   text        NOT NULL CHECK (id_document_type IN ('passport', 'national_id', 'driving_licence', 'other')),
  id_verified        boolean     NOT NULL,
  completed_at       timestamptz NOT NULL DEFAULT now(),
  completed_by       uuid        NOT NULL,
  version            bigint      NOT NULL DEFAULT 1,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         uuid        NOT NULL,
  PRIMARY KEY (organization_id, reservation_id),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE INDEX fd_registration_property_idx ON app.fd_registration (organization_id, property_id);
CALL hos_migration.enable_tenant_rls('app.fd_registration', 'property');
GRANT SELECT, INSERT, UPDATE ON app.fd_registration TO hos_app;

-- Room moves are append-only: the move is B2's (room assignment); this is the front desk's reason.
CREATE TABLE app.fd_room_move (
  id               uuid        PRIMARY KEY,
  organization_id  uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  reservation_id   uuid        NOT NULL,
  from_room_id     uuid,
  to_room_id       uuid        NOT NULL,
  reason           text        NOT NULL CHECK (length(reason) BETWEEN 3 AND 200),
  moved_at         timestamptz NOT NULL DEFAULT now(),
  moved_by         uuid        NOT NULL,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE INDEX fd_room_move_property_idx ON app.fd_room_move (organization_id, property_id, moved_at);
CREATE INDEX fd_room_move_reservation_idx ON app.fd_room_move (organization_id, reservation_id, moved_at);
CALL hos_migration.enable_tenant_rls('app.fd_room_move', 'property');
GRANT SELECT, INSERT ON app.fd_room_move TO hos_app;

-- Recorded overrides of the safe defaults (Q-32 and the room-ready rule are unresolved policy):
--   room_not_ready: checked in to a room housekeeping reports as dirty;
--   balance_due:    checked out with a non-zero folio balance (nothing is waived: the folio stays open).
CREATE TABLE app.fd_exception (
  id               uuid          PRIMARY KEY,
  organization_id  uuid          NOT NULL,
  property_id      uuid          NOT NULL,
  reservation_id   uuid          NOT NULL,
  kind             text          NOT NULL CHECK (kind IN ('room_not_ready', 'balance_due')),
  room_id          uuid,
  amount           numeric(38,4),
  currency         char(3),
  reason           text          NOT NULL CHECK (length(reason) BETWEEN 3 AND 200),
  created_at       timestamptz   NOT NULL DEFAULT now(),
  created_by       uuid          NOT NULL,
  UNIQUE (organization_id, id),
  CHECK (kind <> 'balance_due' OR (amount IS NOT NULL AND currency IS NOT NULL)),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id)
);
CREATE INDEX fd_exception_property_idx ON app.fd_exception (organization_id, property_id, created_at);
CREATE INDEX fd_exception_reservation_idx ON app.fd_exception (organization_id, reservation_id);
CALL hos_migration.enable_tenant_rls('app.fd_exception', 'property');
GRANT SELECT, INSERT ON app.fd_exception TO hos_app;
