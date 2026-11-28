# Database migrations

## Rules (approved: tenancy rev. 2.1 G-01 to G-16)
- Migrations are plain SQL files in `apps/api/db/migrations`, applied in order and **never edited after being applied**; the runner refuses an edited or out-of-order migration.
- **Forward-only.** There are no down migrations. Recovery from a bad migration is a new, reviewed migration (G-10).
- Each release's schema must work with the previous release's code (N-1): add columns as nullable or with defaults; remove or rename only in a later release, after no running code uses the old shape.
- Migration lint (`pnpm --filter @hos/api db:lint`) runs in CI and blocks forbidden statements.
- Role and privilege changes are **bootstrap revisions**, applied by the administrator (break-glass), not migrations (C-23).

## Applying (per cell)
```powershell
# as the migrator role; the URL comes from Secrets Manager, never from a file in the repository
$env:NODE_ENV = 'production'
$env:HOS_DB_MIGRATOR_URL = '<migrator URL with sslmode=verify-full>'
node apps/api/dist/kernel/database/migration/cli.js migrate
```
The runner takes an advisory lock, so two runs cannot interleave. It prints each applied migration; an already-applied set is a no-op.

## Checks after applying
1. The integrity monitor's next run reports 0 violations (forced RLS on every tenant table, history guards enabled, definer-function owners).
2. `/health/ready` stays 200 on running instances.
3. Spot-check the new objects' privileges: runtime roles have no `UPDATE`/`DELETE` on append-only tables.

## When a migration fails part-way
A normal migration runs in one transaction: a failure rolls it back and nothing is recorded as applied. The exception is a **no-transaction migration** (marked `-- hos:no-transaction`, exactly one statement, for example a concurrent index build): if it fails it can leave partial state, such as an `INVALID` index. Check for that (`SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid`) and clean it up through a new reviewed migration. In every case fix forward; never hand-edit the database outside the process. Anything else unexpected: open an incident.

## Bootstrap (new cell, or a new bootstrap revision)
Run once per cell by the gated pipeline as the administrator, under break-glass controls (E-46 draft §2): `node apps/api/dist/kernel/database/migration/cli.js bootstrap` with `HOS_DB_ADMIN_URL`. Then `migrate`. [not built: gated pipeline]
