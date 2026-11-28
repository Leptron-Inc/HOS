# Incident response

**Contacts and paging are not set up** [not built]. Until they are, the founder is the incident lead for every severity.

## Severity
| Level | Examples | Response |
|---|---|---|
| SEV-1 | Cross-tenant data exposure suspected; audit or history integrity violation; credentials exposed; cell down | Immediately; founder notified at once |
| SEV-2 | Degraded cell (high errors or latency), dead letters growing, provisioning failing | Within 1 hour |
| SEV-3 | A single feature failing with a workaround | Next working day |

## First 15 minutes (any severity)
1. **Declare** the incident: severity, lead, a running log (times, actions, findings).
2. **Stabilise**, without destroying evidence:
   - cell down: check `/health/ready`, database status, recent deployments; roll back per DEPLOYMENT_AND_ROLLBACK.md if a release caused it;
   - suspected data exposure or integrity violation: **do not restart or restore yet**; take a database snapshot and preserve logs first.
3. **Communicate** status to affected customers through the account owner. No customer data in incident channels.

## Security and integrity playbooks
- **Integrity violation** (`hos_integrity_violations_total` > 0 or a chain verification failure):
  1. Snapshot the database; export the security log and audit records for the affected organization.
  2. Identify the check (`audit_chain`, `security_chain`, `forced_rls`, `history_guard`, `definer_function`, `history_without_audit`) from the worker's `integrity_violation` log entries.
  3. Review privileged access: break-glass assumptions (CloudTrail), database DDL logs (E-46).
  4. Do not "repair" the chain: the break is evidence. Restore only after the investigation decides.
- **Suspected cross-tenant access:** search the security log for `authz_denied` and `context_mismatch` around the time; check the audit records of both organizations; RLS is forced on every tenant table, so also check for code that used a privileged role.
- **Credential exposure:** revoke sessions for affected users (`POST …/users/{id}/sessions/revoke`); deactivate exposed service identities; rotate connector secrets (Secrets Manager) and the provisioning key (CX-16 V-3); rotate the database password through break-glass.
- **Personal-data breach:** the founder decides on notification duties per jurisdiction (legal input needed, U-013); keep the evidence and timeline.

## After the incident
Within 5 working days: a written review (timeline, cause, impact, what went well, actions with owners). Each action becomes a backlog item; recurring causes get a regression test.
