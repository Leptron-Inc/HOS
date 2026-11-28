-- HOS bootstrap, cluster revision 0003: narrowly scoped reader roles (Phase 1 closure).
-- PROVISIONAL: the security and audit specification and the events specification are not written.
--
-- hos_invalidation_reader: reads only the cache-invalidation feed (organization IDs and cache keys,
--                          never tenant data) so every API and worker instance drops stale permission
--                          and configuration caches (tenancy specification CX-19).
-- hos_seclog_reader:       the security-log operations interface (map §7.2 "Reading"): SELECT on the
--                          system security log and full-fidelity rules, INSERT of fidelity rules only.
CREATE ROLE hos_invalidation_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
CREATE ROLE hos_seclog_reader       LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;

ALTER ROLE hos_invalidation_reader SET timezone = 'UTC';
ALTER ROLE hos_seclog_reader       SET timezone = 'UTC';
