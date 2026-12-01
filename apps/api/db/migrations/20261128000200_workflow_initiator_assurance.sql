-- Closure item A: privileged workflow actions run on behalf of their initiator and require that the
-- initiator had verified MFA when the work was started (expand-only, G-01; defaults keep existing rows
-- valid and conservative: no MFA).
ALTER TABLE app.wf_instance ADD COLUMN initiated_with_mfa boolean NOT NULL DEFAULT false;
ALTER TABLE app.wf_scheduled_task ADD COLUMN owner_with_mfa boolean NOT NULL DEFAULT false;
