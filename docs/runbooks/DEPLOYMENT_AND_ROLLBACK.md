# Deployment and rollback

## Preconditions (every release)
1. The release commit is on `main`, reviewed, and its GitHub CI run passed (format, lint, typecheck, build, boundaries, migration lint, unit, integration).
2. Release notes list: migrations included, configuration changes (new or changed environment variables), and whether the release is **N-1 compatible** (the previous version can run against the new schema). A release that is not N-1 compatible cannot be rolled back by redeploying; it needs the founder's explicit approval.
3. A recent restore drill passed (BACKUP_AND_RESTORE.md).

## Order of operations (per cell)
1. **Announce** the window in the incident channel.
2. **Snapshot** the database (manual RDS snapshot, named `hos-<cell>-pre-<version>`). [not built: automation]
3. **Migrate** (DATABASE_MIGRATIONS.md). The running version keeps serving: migrations are additive and the old code ignores new columns (N-1).
4. **Deploy the worker**, then **the API**, one instance at a time. [not built: pipeline, container images]
   - Each new instance must pass `/health/ready` before the next old one stops.
   - The cache-invalidation feed keeps instances consistent across versions (closure item C).
5. **Verify** (15 minutes):
   - `/health/ready` 200 on every instance; error rate and p95 latency within the previous day's range;
   - outbox backlog draining (`hos_outbox_pending` falling), no new dead letters;
   - `hos_integrity_violations_total` unchanged at 0;
   - a smoke test: sign in, read the organization, one write (for example a department rename) and its audit record.
6. **Close** the window, recording the version, migrations and verification results.

## Rollback
- **Code only (no migration, or N-1 compatible migration):** redeploy the previous version in the same order (worker, then API). The newer schema stays; that is safe by N-1 compatibility.
- **A migration is faulty:** do **not** edit or revert applied migrations (forward-only, G-01). Ship a forward fix (G-10) through the normal process. If data was damaged, follow BACKUP_AND_RESTORE.md (point-in-time recovery) under incident response.
- **Control Plane:** independent of cells; roll back the same way. Provisioning calls are idempotent, so retries after a rollback are safe.

## Configuration changes
Environment variables are validated at startup (`loadConfig`); an invalid value stops the process before it serves traffic. Change them one instance at a time and watch readiness. Secrets come from Secrets Manager or the task role, never from files in the image.
