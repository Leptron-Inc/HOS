# Backup and restore

**Targets (RPO/RTO) are not set** (U-021). Until they are, the values below are working assumptions to be confirmed by the founder.

## What is backed up
| Data | Mechanism | Notes |
|---|---|---|
| Cell database (RDS) | Automated backups with point-in-time recovery (retention proposed 7 days in production); manual snapshot before each release | Encrypted with the RDS KMS key |
| Control Plane database | Same, separate instance | |
| Documents (S3) | Bucket versioning; deletion lifecycle is P5's | Encrypted with the documents key |
| Connector secrets | Secrets Manager (recovery window `SECRETS_MANAGER_RECOVERY_WINDOW_DAYS`) | |
| Audit and security-log chains | In the database backup; chain heads exported outside it once E-46 L-6 is built | |

## Restore drill (monthly, and before the first production release)
1. Restore the latest automated backup to a **new** instance `hos-<cell>-drill-<date>` (never over the live one).
2. Run the integrity monitor against it (`MONITOR_DATABASE_URL` pointing at the drill instance): audit chains, security chain, history-versus-audit cross-check must all verify.
3. Start one API instance against it in an isolated network and run the smoke test (sign in, read, one write).
4. Record: restore duration (measured RTO), restore point (measured RPO), integrity result. Delete the drill instance.

## Restore after data loss or corruption
1. Open an incident (INCIDENT_RESPONSE.md). Stop writes: scale API and worker to zero for the affected cell.
2. Choose the restore point: just before the damaging change (from audit records and database logs).
3. Point-in-time restore to a new instance; run the integrity monitor on it.
4. Decide with the incident lead whether changes after the restore point must be replayed (audit records show what was lost). Never silently drop confirmed business records.
5. Switch the cell's database URL to the restored instance (Secrets Manager), start the worker, then the API; verify as in a deployment.
6. Keep the damaged instance (stopped) until the post-incident review is complete.

## Notes
- The outbox and inbox make event delivery safe across a restore: consumers deduplicate by event ID.
- A restore does not undo actions already taken outside HOS (payments, messages). The incident review must list them.
