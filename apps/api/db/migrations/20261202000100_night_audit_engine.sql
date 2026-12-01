-- Night audit engine (O1; TQ-04 option B). Adds, on top of the business-day record:
--   * every audit execution as a durable run (running, completed, failed) with its steps, the exceptions
--     seen at the start, the overrides applied and the error of a failed run;
--   * the daily snapshot: written once, in the same transaction that closes the day and opens the next,
--     never updated or deleted (C-04: no UPDATE or DELETE for any runtime role);
--   * a guard that makes a closed business day immutable.
-- Forward-only (G-01).

CREATE TABLE app.fd_night_audit_run (
  id                  uuid        PRIMARY KEY,
  organization_id     uuid        NOT NULL,
  property_id         uuid        NOT NULL,
  business_date       date        NOT NULL,
  attempt             integer     NOT NULL CHECK (attempt >= 1),
  status              text        NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
  started_at          timestamptz NOT NULL,
  started_by          uuid        NOT NULL,
  -- Refreshed after every step; a run that stops refreshing is interrupted and may be taken over.
  heartbeat_at        timestamptz NOT NULL,
  finished_at         timestamptz,
  mark_no_shows       boolean     NOT NULL,
  -- Exceptions seen when the run started (code, severity, count), and the overrides applied to them
  -- (code, reason, who). Both are evidence; neither is changed afterwards.
  exceptions          jsonb       NOT NULL DEFAULT '[]'::jsonb,
  overrides           jsonb       NOT NULL DEFAULT '[]'::jsonb,
  -- Progress by step (no_shows, room_charges, snapshot, advance, next_night_charges).
  steps               jsonb       NOT NULL DEFAULT '{}'::jsonb,
  error_code          text,
  error_detail        text        CHECK (error_detail IS NULL OR length(error_detail) <= 500),
  next_business_date  date,
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id),
  CHECK ((status = 'running') = (finished_at IS NULL)),
  CHECK ((status = 'failed') = (error_code IS NOT NULL)),
  CHECK (status <> 'completed' OR next_business_date IS NOT NULL)
);
-- One execution at a time per property (simultaneous attempts: exactly one proceeds).
CREATE UNIQUE INDEX fd_night_audit_run_running_idx
  ON app.fd_night_audit_run (organization_id, property_id) WHERE status = 'running';
-- A business date is closed by exactly one completed run.
CREATE UNIQUE INDEX fd_night_audit_run_completed_idx
  ON app.fd_night_audit_run (organization_id, property_id, business_date) WHERE status = 'completed';
CREATE INDEX fd_night_audit_run_started_idx
  ON app.fd_night_audit_run (organization_id, property_id, started_at);
CALL hos_migration.enable_tenant_rls('app.fd_night_audit_run', 'property');
GRANT SELECT, INSERT, UPDATE ON app.fd_night_audit_run TO hos_app;

-- The daily snapshot. `figures` holds the day's operational and financial figures as they stood when
-- the day was closed; `checksum` is the SHA-256 of their canonical JSON, so any later change is detectable.
CREATE TABLE app.fd_business_day_snapshot (
  id                uuid        PRIMARY KEY,
  organization_id   uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  business_date     date        NOT NULL,
  run_id            uuid        NOT NULL,
  figures           jsonb       NOT NULL,
  checksum          text        NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid        NOT NULL,
  UNIQUE (organization_id, property_id, business_date),
  FOREIGN KEY (organization_id, property_id) REFERENCES app.tenant_property (organization_id, id),
  FOREIGN KEY (organization_id, run_id) REFERENCES app.fd_night_audit_run (organization_id, id)
);
CREATE INDEX fd_business_day_snapshot_run_idx
  ON app.fd_business_day_snapshot (organization_id, run_id);
CALL hos_migration.enable_tenant_rls('app.fd_business_day_snapshot', 'property');
GRANT SELECT, INSERT ON app.fd_business_day_snapshot TO hos_app;

-- A closed business day never changes (its figures live in the snapshot). Belt and braces beside the
-- application: the database itself refuses to edit a closed day, whatever role asks.
CREATE FUNCTION kernel.fd_business_day_closed_is_final() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'a closed business day cannot be changed' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER closed_is_final BEFORE UPDATE ON app.fd_business_day
  FOR EACH ROW EXECUTE FUNCTION kernel.fd_business_day_closed_is_final();
