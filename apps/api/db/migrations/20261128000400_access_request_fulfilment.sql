-- Access-request fulfilment and secure export (Phase 1 closure item B; module map P7
-- "data-protection requests (access, erasure)", E-34).
--
-- Access requests now follow: received -> approved | rejected (review, compliance:data_request:approve)
-- -> processing (worker export job, leased) -> completed (an export exists) | failed.
-- A request is 'completed' only when its export was stored and its metadata recorded in the same
-- transaction as the status change. Erasure requests keep their existing flow.
--
-- The export content is encrypted in the cell's document storage, bound to the organization
-- (StorageContext). Only its opaque key, size and SHA-256 are kept here; the key never leaves the
-- server. Exports expire; the worker deletes expired content and records the purge.

ALTER TABLE app.sec_data_request DROP CONSTRAINT sec_data_request_status_check;
ALTER TABLE app.sec_data_request ADD CONSTRAINT sec_data_request_status_check CHECK (status IN
  ('received', 'approved', 'processing', 'completed', 'rejected', 'failed'));

ALTER TABLE app.sec_data_request
  ADD COLUMN reviewed_by         uuid,
  ADD COLUMN reviewed_at         timestamptz,
  ADD COLUMN attempts            smallint    NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 100),
  ADD COLUMN lease_until         timestamptz,
  ADD COLUMN failure_code        text        CHECK (failure_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  ADD COLUMN export_storage_key  text        CHECK (length(export_storage_key) BETWEEN 1 AND 200),
  ADD COLUMN export_size_bytes   bigint      CHECK (export_size_bytes >= 0),
  ADD COLUMN export_sha256       bytea       CHECK (length(export_sha256) = 32),
  ADD COLUMN export_expires_at   timestamptz,
  ADD COLUMN export_purged_at    timestamptz;

ALTER TABLE app.sec_data_request
  ADD CONSTRAINT sec_data_request_review_check
    CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL)),
  ADD CONSTRAINT sec_data_request_failure_check
    CHECK ((status = 'failed') = (failure_code IS NOT NULL)),
  -- Review and export apply to access requests only.
  ADD CONSTRAINT sec_data_request_access_only_check
    CHECK (request_type = 'access' OR (status NOT IN ('approved', 'failed') AND export_expires_at IS NULL)),
  -- A completed access request always has (or had, before expiry) an export.
  ADD CONSTRAINT sec_data_request_export_check
    CHECK (request_type <> 'access' OR status <> 'completed'
           OR (export_size_bytes IS NOT NULL AND export_sha256 IS NOT NULL AND export_expires_at IS NOT NULL
               AND (export_storage_key IS NOT NULL OR export_purged_at IS NOT NULL))),
  ADD CONSTRAINT sec_data_request_purge_check
    CHECK (export_purged_at IS NULL OR export_storage_key IS NULL);

-- Due work, listed across tenants by hos_relay (column-level SELECT only, as for workflow due work);
-- each item is then processed in its own tenant transaction under the export identity.
CREATE INDEX sec_data_request_export_due_idx ON app.sec_data_request (status, lease_until)
  WHERE request_type = 'access' AND status IN ('approved', 'processing');
CREATE INDEX sec_data_request_export_expiry_idx ON app.sec_data_request (export_expires_at)
  WHERE export_storage_key IS NOT NULL;

GRANT USAGE ON SCHEMA app TO hos_relay;
CREATE POLICY relay_access ON app.sec_data_request AS PERMISSIVE FOR ALL TO hos_relay USING (true) WITH CHECK (false);
GRANT SELECT (id, organization_id, request_type, status, lease_until, export_storage_key, export_expires_at)
  ON app.sec_data_request TO hos_relay;
