-- Security-log operations interface (Phase 1 closure item D; module map §7.2).
--
-- 1. Every read of the security log is itself recorded in the log (map §7.2 "Each read is itself
--    recorded in the security log"): a new outcome 'log_access'. Existing rows are unaffected.
-- 2. Full-fidelity mode is durable and shared by every writer instance of the cell: a rule table
--    instead of per-process memory. Rules are never deleted and never re-enabled; a rule can only be
--    disabled once. Turning a rule on or off is recorded in the hash-chained log in the same
--    transaction (writer side).
-- 3. hos_seclog_reader (bootstrap cluster/0003) reads the log and the chain head; it has no INSERT,
--    UPDATE or DELETE on the log, so records stay immutable. hos_seclog_writer still cannot read the
--    log (map §7.2); it reads only the rule table.

ALTER TABLE audit.security_event DROP CONSTRAINT security_event_outcome_check;
ALTER TABLE audit.security_event ADD CONSTRAINT security_event_outcome_check CHECK (outcome IN
  ('authn_failed', 'context_missing', 'tenant_unknown', 'authz_denied', 'context_mismatch', 'fidelity_mode', 'log_access'));

CREATE TABLE audit.security_fidelity_rule (
  id                           uuid        PRIMARY KEY,
  source_address               inet,
  route_template               text        CHECK (length(route_template) BETWEEN 1 AND 300),
  claimed_tenant_id_untrusted  uuid,
  enabled_at                   timestamptz NOT NULL DEFAULT clock_timestamp(),
  enabled_until                timestamptz NOT NULL,
  enabled_by                   uuid        NOT NULL,
  disabled_at                  timestamptz,
  disabled_by                  uuid,
  -- A rule always has a defined scope (map §7.2: "for a defined scope").
  CHECK (source_address IS NOT NULL OR route_template IS NOT NULL OR claimed_tenant_id_untrusted IS NOT NULL),
  -- For a limited time: at most 24 hours.
  CHECK (enabled_until > enabled_at AND enabled_until <= enabled_at + interval '24 hours'),
  CHECK ((disabled_at IS NULL) = (disabled_by IS NULL))
);
CREATE INDEX security_fidelity_rule_active_idx ON audit.security_fidelity_rule (enabled_until)
  WHERE disabled_at IS NULL;

-- A rule's scope and lifetime never change; it can be disabled exactly once.
CREATE FUNCTION audit.security_fidelity_rule_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.disabled_at IS NOT NULL
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.source_address IS DISTINCT FROM OLD.source_address
     OR NEW.route_template IS DISTINCT FROM OLD.route_template
     OR NEW.claimed_tenant_id_untrusted IS DISTINCT FROM OLD.claimed_tenant_id_untrusted
     OR NEW.enabled_at IS DISTINCT FROM OLD.enabled_at
     OR NEW.enabled_until IS DISTINCT FROM OLD.enabled_until
     OR NEW.enabled_by IS DISTINCT FROM OLD.enabled_by THEN
    RAISE EXCEPTION 'security fidelity rules are immutable except for a single disable'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION audit.security_fidelity_rule_guard() FROM PUBLIC;
CREATE TRIGGER security_fidelity_rule_guard BEFORE UPDATE ON audit.security_fidelity_rule
  FOR EACH ROW EXECUTE FUNCTION audit.security_fidelity_rule_guard();

REVOKE ALL ON audit.security_fidelity_rule FROM PUBLIC;
GRANT SELECT, INSERT ON audit.security_fidelity_rule TO hos_seclog_writer;
GRANT UPDATE (disabled_at, disabled_by) ON audit.security_fidelity_rule TO hos_seclog_writer;
GRANT SELECT ON audit.security_fidelity_rule TO hos_seclog_reader, hos_monitor;

GRANT USAGE ON SCHEMA audit TO hos_seclog_reader;
GRANT SELECT ON audit.security_event TO hos_seclog_reader;
GRANT SELECT ON audit.security_chain_head TO hos_seclog_reader;
