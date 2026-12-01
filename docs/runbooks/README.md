# HOS operational runbooks

**Status:** DRAFT (2026-11-29). Written for the architecture as built (D-014 to D-025, tenancy rev. 2.1). **No production environment exists yet**: steps that depend on infrastructure not yet defined (production OpenTofu, container images, the deployment pipeline) are marked **[not built]**. The procedures must be rehearsed in the validation environment before they are relied on.

| Runbook | Use it when |
|---|---|
| [DEPLOYMENT_AND_ROLLBACK.md](DEPLOYMENT_AND_ROLLBACK.md) | Releasing a new version, or backing one out |
| [DATABASE_MIGRATIONS.md](DATABASE_MIGRATIONS.md) | Applying schema changes; recovering from a bad migration |
| [BACKUP_AND_RESTORE.md](BACKUP_AND_RESTORE.md) | Restore drills; restoring after data loss or corruption |
| [INCIDENT_RESPONSE.md](INCIDENT_RESPONSE.md) | Anything that hurts availability, integrity or security |

Common facts:
- **Processes per cell:** API (`dist/main.js`), worker (`dist/main-worker.js`); Control Plane separately (`apps/control-plane`).
- **Health:** `GET /health/live` (process), `GET /health/ready` (database reachable; 503 otherwise). Operations port (`OPS_PORT`, not public): `/metrics` (Prometheus), `/diagnostics`.
- **Database roles:** runtime roles never own tables; migrations run as `hos_migrator` (owner through `SET ROLE`), bootstrap as the administrator (break-glass, E-46 draft).
- **Integrity monitor** (worker with `MONITOR_DATABASE_URL`): every 15 minutes; `hos_integrity_violations_total` must stay 0.
