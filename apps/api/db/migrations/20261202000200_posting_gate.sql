-- Posting gate (O1 night audit; financial consistency of the daily snapshot). Forward-only (G-01).
--
-- Every financial write (folio postings, payment captures, refunds, check-in and check-out) calls
-- kernel.posting_gate(property) inside its own transaction. The gate
--   1. takes a SHARED transaction-scoped advisory lock for the property,
--   2. reads the authoritative open business date from the database (never a cache),
--   3. refuses the write while the day is frozen for closing.
-- The night audit takes the same lock EXCLUSIVELY to freeze the day: it waits for in-flight writers to
-- commit, and later writers are refused until the audit finishes, fails, or the freeze expires. The
-- figures are computed under the freeze and the day is closed in a transaction that re-verifies it.

ALTER TABLE app.fd_business_day
  ADD COLUMN freeze_run_id uuid,
  ADD COLUMN freeze_until  timestamptz,
  ADD CONSTRAINT fd_business_day_freeze_pair CHECK ((freeze_run_id IS NULL) = (freeze_until IS NULL)),
  ADD CONSTRAINT fd_business_day_freeze_open_only CHECK (status = 'open' OR freeze_run_id IS NULL);

-- M5 records the business date its payments and refunds belong to (set inside the gated transaction),
-- so the day's M5 totals do not depend on clocks. Rows from before this column fall back to instants.
ALTER TABLE app.pay_payment ADD COLUMN business_date date;
ALTER TABLE app.pay_refund  ADD COLUMN business_date date;
CREATE INDEX pay_payment_business_date_idx ON app.pay_payment (organization_id, property_id, business_date);
CREATE INDEX pay_refund_business_date_idx  ON app.pay_refund  (organization_id, property_id, business_date);

CREATE FUNCTION kernel.posting_gate(p_property uuid) RETURNS date
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org   uuid := current_setting('hos.organization_id')::uuid;
  v_prev  text := current_setting('lock_timeout');
  v_date  date;
  v_until timestamptz;
BEGIN
  -- A writer never waits longer than this for the audit's brief exclusive moments.
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(v_org::text || '|posting|' || p_property::text, 0));
  PERFORM set_config('lock_timeout', v_prev, true);
  SELECT business_date, freeze_until INTO v_date, v_until
    FROM app.fd_business_day
   WHERE organization_id = v_org AND property_id = p_property AND status = 'open';
  IF NOT FOUND THEN
    RETURN NULL;  -- no business day yet: the property trades on its calendar date
  END IF;
  IF v_until IS NOT NULL AND v_until > clock_timestamp() THEN
    RAISE EXCEPTION 'business_day_closing';
  END IF;
  RETURN v_date;
END $$;
REVOKE ALL ON FUNCTION kernel.posting_gate(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.posting_gate(uuid) TO hos_app;

-- The audit's side of the gate. All three use the database clock, never the application's.
-- Freezes the open day for one audit run (NULL when there is no open day, or another live run holds it).
CREATE FUNCTION kernel.freeze_business_day(p_property uuid, p_run uuid, p_seconds integer) RETURNS date
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org  uuid := current_setting('hos.organization_id')::uuid;
  v_date date;
BEGIN
  UPDATE app.fd_business_day
     SET freeze_run_id = p_run, freeze_until = clock_timestamp() + make_interval(secs => p_seconds)
   WHERE organization_id = v_org AND property_id = p_property AND status = 'open'
     -- A free day, or one whose freeze (another run's) has lapsed, may be taken; a run extends its own
     -- freeze only while it is live. A lapsed freeze is lost for good: writes may have been admitted.
     AND (freeze_run_id IS NULL
          OR (freeze_run_id <> p_run AND freeze_until <= clock_timestamp())
          OR (freeze_run_id = p_run AND freeze_until > clock_timestamp()))
  RETURNING business_date INTO v_date;
  RETURN v_date;
END $$;

-- Lifts the freeze held by a run (a failed or superseded audit).
CREATE FUNCTION kernel.release_business_day(p_property uuid, p_run uuid) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE app.fd_business_day
     SET freeze_run_id = NULL, freeze_until = NULL
   WHERE organization_id = current_setting('hos.organization_id')::uuid
     AND property_id = p_property AND status = 'open' AND freeze_run_id = p_run;
END $$;

-- True while this run still holds a live freeze on that open business date.
CREATE FUNCTION kernel.business_day_freeze_valid(p_property uuid, p_run uuid, p_date date) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM app.fd_business_day
     WHERE organization_id = current_setting('hos.organization_id')::uuid
       AND property_id = p_property AND business_date = p_date AND status = 'open'
       AND freeze_run_id = p_run AND freeze_until > clock_timestamp());
$$;
REVOKE ALL ON FUNCTION kernel.freeze_business_day(uuid, uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION kernel.release_business_day(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION kernel.business_day_freeze_valid(uuid, uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION kernel.freeze_business_day(uuid, uuid, integer) TO hos_app;
GRANT EXECUTE ON FUNCTION kernel.release_business_day(uuid, uuid) TO hos_app;
GRANT EXECUTE ON FUNCTION kernel.business_day_freeze_valid(uuid, uuid, date) TO hos_app;
