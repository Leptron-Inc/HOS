-- Cross-instance cache invalidation feed (tenancy specification CX-19; Phase 1 closure item C).
-- Written in the SAME transaction as the permission or configuration change (durable: it exists
-- exactly when the change committed). Every instance reads it as hos_invalidation_reader, woken by
-- NOTIFY and polling with an overlap window, so late commits, duplicates and lost notifications are
-- all handled; invalidation is idempotent. Rows carry organization IDs and cache keys only.
-- PROVISIONAL: the events specification is not written; policy name invalidation_read is new.

CREATE TABLE eventing.cache_invalidation (
  id               uuid        PRIMARY KEY,
  sequence         bigint      GENERATED ALWAYS AS IDENTITY UNIQUE,
  organization_id  uuid        NOT NULL REFERENCES app.tenant_organization (id),
  cache            text        NOT NULL CHECK (cache IN ('iam_grants', 'configuration')),
  cache_key        text        NOT NULL CHECK (cache_key ~ '^(\*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'),
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, id)
);
-- Feed scan by time across tenants (B-13 exception, listed in the manifest).
CREATE INDEX cache_invalidation_created_idx ON eventing.cache_invalidation (created_at, sequence);
CALL hos_migration.enable_tenant_rls('eventing.cache_invalidation', 'organization');
GRANT INSERT ON eventing.cache_invalidation TO hos_app;

GRANT USAGE ON SCHEMA eventing TO hos_invalidation_reader;
CREATE POLICY invalidation_read ON eventing.cache_invalidation AS PERMISSIVE FOR SELECT TO hos_invalidation_reader USING (true);
GRANT SELECT (sequence, organization_id, cache, cache_key, created_at) ON eventing.cache_invalidation TO hos_invalidation_reader;

-- Retention: the relay deletes feed rows older than the overlap window (they have been applied).
CREATE POLICY relay_access ON eventing.cache_invalidation AS PERMISSIVE FOR ALL TO hos_relay USING (true) WITH CHECK (false);
GRANT SELECT (id, created_at), DELETE ON eventing.cache_invalidation TO hos_relay;

-- Low-latency wake-up: one NOTIFY per inserting statement, delivered on commit (no payload).
CREATE FUNCTION eventing.notify_cache_invalidation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_catalog.pg_notify('hos_cache_invalidation', '');
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION eventing.notify_cache_invalidation() FROM PUBLIC;
CREATE TRIGGER notify_invalidation AFTER INSERT ON eventing.cache_invalidation
  FOR EACH STATEMENT EXECUTE FUNCTION eventing.notify_cache_invalidation();
