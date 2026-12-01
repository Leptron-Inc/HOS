import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { CellClient, CellResponse } from '../infrastructure/cell-client.js';
import { appendAudit, verifyAuditChain, type Queryable } from '../infrastructure/database.js';
import { isOperatorPermission, type OperatorPermission } from './permissions.js';

/**
 * C1 Customer Management and C2 Property Management, minimal Tier 0 (module map): the customer
 * organization and property registry, and orchestration of provisioning through the cell API.
 *
 * Every write is audited in the Control Plane audit chain with a correlation ID, which is also sent
 * to the cell (the cell audits its own steps, map §1.2). Calls to the cell are idempotent PUTs, so
 * a failed step can be retried. The cell's first-administrator invitation token is returned to the
 * operator exactly once and never stored by the Control Plane.
 *
 * Not implemented here (unresolved, needs approval): country/jurisdiction templates and their review
 * (D-012 steps 2-5, U-012 to U-020). Configuration values are entered by the operator and validated
 * by the cell's setting registry.
 */
export type Run = <T>(work: (client: Queryable) => Promise<T>) => Promise<T>;

export interface Operator {
  readonly subject: string;
  readonly displayName: string;
  readonly permissions: readonly OperatorPermission[];
}

export class RegistryError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
  ) {
    super(code);
  }
}

const name = z.string().trim().min(1).max(200);
export const OrganizationInput = z.strictObject({
  display_name: name,
  first_administrator_name: name,
  cell_id: z
    .string()
    .regex(/^[a-z0-9-]{1,64}$/)
    .optional(),
});
/** Template-level settings the cell accepts in a provisioning snapshot (P8 registry). */
export const ConfigurationInput = z.strictObject({
  'localization.time_zone': z.string().min(1).max(64).optional(),
  'localization.default_language': z.string().min(2).max(35).optional(),
  'localization.currency': z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  'features.workflow_triggers': z.boolean().optional(),
});
export const PropertyInput = z.strictObject({
  display_name: name,
  country_code: z.string().regex(/^[A-Z]{2}$/),
  status: z.enum(['active', 'inactive']).default('active'),
  configuration: ConfigurationInput.default({}),
});
export const StatusInput = z.strictObject({ status: z.enum(['active', 'inactive']) });
export const OperatorInput = z.strictObject({
  display_name: name,
  permissions: z.array(z.string()).max(10),
  status: z.enum(['active', 'revoked']).default('active'),
});

interface OrganizationRow {
  id: string;
  display_name: string;
  cell_id: string;
  first_admin_display_name: string;
  provisioning_status: string;
  invitation_issued_at: Date | null;
  last_error: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}
interface PropertyRow {
  id: string;
  organization_id: string;
  display_name: string;
  country_code: string;
  requested_status: 'active' | 'inactive';
  lifecycle_status: string;
  configuration: Record<string, unknown>;
  config_version: number;
  applied_config_version: number;
  last_error: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

const organizationView = (r: OrganizationRow) => ({
  id: r.id,
  display_name: r.display_name,
  cell_id: r.cell_id,
  first_administrator_name: r.first_admin_display_name,
  provisioning_status: r.provisioning_status,
  invitation_issued_at: r.invitation_issued_at?.toISOString() ?? null,
  last_error: r.last_error,
  version: r.version,
  created_at: r.created_at.toISOString(),
  updated_at: r.updated_at.toISOString(),
});
const propertyView = (r: PropertyRow) => ({
  id: r.id,
  organization_id: r.organization_id,
  display_name: r.display_name,
  country_code: r.country_code,
  requested_status: r.requested_status,
  lifecycle_status: r.lifecycle_status,
  configuration: r.configuration,
  config_version: r.config_version,
  applied_config_version: r.applied_config_version,
  configuration_in_sync: r.config_version === r.applied_config_version,
  last_error: r.last_error,
  version: r.version,
  created_at: r.created_at.toISOString(),
  updated_at: r.updated_at.toISOString(),
});

export class RegistryService {
  constructor(
    private readonly run: Run,
    private readonly cells: CellClient,
  ) {}

  // ---------- Organizations (C1) ----------

  listOrganizations() {
    return this.run(async (c) => {
      const rows = await c.query<OrganizationRow & { property_count: string }>(
        `SELECT o.*, (SELECT count(*) FROM cp.property_registration p WHERE p.organization_id = o.id) AS property_count
           FROM cp.customer_organization o ORDER BY o.created_at DESC LIMIT 500`,
      );
      return rows.rows.map((r) => ({
        ...organizationView(r),
        property_count: Number(r.property_count),
      }));
    });
  }

  getOrganization(id: string) {
    return this.run(async (c) => {
      const org = await this.organizationRow(c, id);
      const properties = await c.query<PropertyRow>(
        'SELECT * FROM cp.property_registration WHERE organization_id = $1 ORDER BY created_at',
        [id],
      );
      const requests = await c.query<Record<string, unknown>>(
        `SELECT id, property_id, step, outcome, http_status, error_code, correlation_id, requested_by, started_at, completed_at
           FROM cp.provisioning_request WHERE organization_id = $1 ORDER BY completed_at DESC LIMIT 100`,
        [id],
      );
      return {
        organization: organizationView(org),
        properties: properties.rows.map(propertyView),
        provisioning_requests: requests.rows,
      };
    });
  }

  /** Registers the organization, then provisions it in its cell (with the first-administrator invitation). */
  async createOrganization(operator: Operator, raw: unknown) {
    const input = parse(OrganizationInput, raw);
    const cellId = input.cell_id ?? this.cells.cellIds()[0] ?? '';
    if (!this.cells.cellIds().includes(cellId)) throw new RegistryError(400, 'cell_unknown');
    const id = randomUUID();
    const correlationId = randomUUID();
    await this.run(async (c) => {
      await c.query<Record<string, unknown>>(
        `INSERT INTO cp.customer_organization (id, display_name, cell_id, first_admin_display_name, provisioning_status, created_by, updated_by)
         VALUES ($1, $2, $3, $4, 'pending', $5, $5)`,
        [id, input.display_name, cellId, input.first_administrator_name, operator.subject],
      );
      await appendAudit(c, {
        actor: operator.subject,
        action: 'cp.customer.created',
        entityType: 'customer_organization',
        entityId: id,
        correlationId,
        payload: { display_name: input.display_name, cell_id: cellId },
      });
    });
    return this.provisionOrganization(operator, id, correlationId);
  }

  /** Provisions (or re-provisions, idempotently) the organization in its cell. */
  async provisionOrganization(operator: Operator, id: string, correlationId = randomUUID()) {
    const org = await this.run((c) => this.organizationRow(c, id));
    const started = new Date();
    const response = await this.cells.put(
      org.cell_id,
      `/v1/provisioning/organizations/${org.id}`,
      {
        display_name: org.display_name,
        first_administrator: { display_name: org.first_admin_display_name },
      },
      correlationId,
    );
    const invitation = response.errorCode === null ? invitationOf(response) : null;
    const updated = await this.run(async (c) => {
      await this.recordRequest(
        c,
        operator,
        org.id,
        null,
        'organization',
        response,
        correlationId,
        started,
      );
      const row = await c.query<OrganizationRow>(
        `UPDATE cp.customer_organization
            SET provisioning_status = $2, last_error = $3, version = version + 1, updated_at = now(), updated_by = $4,
                invitation_issued_at = CASE WHEN $5 THEN now() ELSE invitation_issued_at END
          WHERE id = $1 RETURNING *`,
        [
          org.id,
          response.errorCode === null ? 'provisioned' : 'failed',
          response.errorCode,
          operator.subject,
          invitation !== null,
        ],
      );
      await appendAudit(c, {
        actor: operator.subject,
        action:
          response.errorCode === null
            ? 'cp.customer.provisioned'
            : 'cp.customer.provisioning_failed',
        entityType: 'customer_organization',
        entityId: org.id,
        correlationId,
        payload: {
          cell_id: org.cell_id,
          http_status: response.status,
          error_code: response.errorCode,
          invitation_issued: invitation !== null,
        },
      });
      return row.rows[0] as OrganizationRow;
    });
    return { organization: organizationView(updated), first_administrator_invitation: invitation };
  }

  // ---------- Properties (C2) ----------

  async createProperty(operator: Operator, organizationId: string, raw: unknown) {
    const input = parse(PropertyInput, raw);
    const org = await this.run((c) => this.organizationRow(c, organizationId));
    if (org.provisioning_status !== 'provisioned')
      throw new RegistryError(409, 'organization_not_provisioned');
    const id = randomUUID();
    const correlationId = randomUUID();
    await this.run(async (c) => {
      await c.query<Record<string, unknown>>(
        `INSERT INTO cp.property_registration (id, organization_id, display_name, country_code, requested_status, lifecycle_status,
           configuration, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $7)`,
        [
          id,
          organizationId,
          input.display_name,
          input.country_code,
          input.status,
          JSON.stringify(input.configuration),
          operator.subject,
        ],
      );
      await appendAudit(c, {
        actor: operator.subject,
        action: 'cp.property.provisioning_requested',
        entityType: 'property_registration',
        entityId: id,
        correlationId,
        payload: {
          organization_id: organizationId,
          country_code: input.country_code,
          status: input.status,
        },
      });
    });
    return this.provisionProperty(operator, id, correlationId);
  }

  /** Provisions the property and applies its configuration in the cell (idempotent; also the retry). */
  async provisionProperty(operator: Operator, propertyId: string, correlationId = randomUUID()) {
    const { org, property } = await this.run(async (c) => {
      const p = await this.propertyRow(c, propertyId);
      return { property: p, org: await this.organizationRow(c, p.organization_id) };
    });
    const started = new Date();
    const response = await this.cells.put(
      org.cell_id,
      `/v1/provisioning/organizations/${org.id}/properties/${property.id}`,
      { display_name: property.display_name, status: property.requested_status },
      correlationId,
    );
    await this.run(async (c) => {
      await this.recordRequest(
        c,
        operator,
        org.id,
        property.id,
        'property',
        response,
        correlationId,
        started,
      );
      await c.query<Record<string, unknown>>(
        `UPDATE cp.property_registration SET lifecycle_status = $2, last_error = $3, version = version + 1,
                updated_at = now(), updated_by = $4 WHERE id = $1`,
        [
          property.id,
          response.errorCode === null ? property.requested_status : 'failed',
          response.errorCode,
          operator.subject,
        ],
      );
      await appendAudit(c, {
        actor: operator.subject,
        action:
          response.errorCode === null
            ? 'cp.property.provisioning_completed'
            : 'cp.property.provisioning_failed',
        entityType: 'property_registration',
        entityId: property.id,
        correlationId,
        payload: {
          status: property.requested_status,
          http_status: response.status,
          error_code: response.errorCode,
        },
      });
    });
    if (response.errorCode === null && property.applied_config_version < property.config_version) {
      return this.applyConfiguration(operator, property.id, correlationId);
    }
    return this.propertyDetail(property.id);
  }

  async setPropertyStatus(operator: Operator, propertyId: string, raw: unknown) {
    const input = parse(StatusInput, raw);
    const correlationId = randomUUID();
    await this.run(async (c) => {
      const p = await this.propertyRow(c, propertyId);
      await c.query<Record<string, unknown>>(
        `UPDATE cp.property_registration SET requested_status = $2, version = version + 1, updated_at = now(), updated_by = $3 WHERE id = $1`,
        [propertyId, input.status, operator.subject],
      );
      await appendAudit(c, {
        actor: operator.subject,
        action: 'cp.property.status_requested',
        entityType: 'property_registration',
        entityId: propertyId,
        correlationId,
        payload: { status: { before: p.requested_status, after: input.status } },
      });
    });
    return this.provisionProperty(operator, propertyId, correlationId);
  }

  async updateConfiguration(operator: Operator, propertyId: string, raw: unknown) {
    const input = parse(ConfigurationInput, raw);
    const correlationId = randomUUID();
    await this.run(async (c) => {
      const p = await this.propertyRow(c, propertyId);
      await c.query<Record<string, unknown>>(
        `UPDATE cp.property_registration SET configuration = $2, config_version = config_version + 1, version = version + 1,
                updated_at = now(), updated_by = $3 WHERE id = $1`,
        [propertyId, JSON.stringify(input), operator.subject],
      );
      await appendAudit(c, {
        actor: operator.subject,
        action: 'cp.property.configuration_changed',
        entityType: 'property_registration',
        entityId: propertyId,
        correlationId,
        payload: { keys: Object.keys(input).sort(), config_version: p.config_version + 1 },
      });
    });
    return this.applyConfiguration(operator, propertyId, correlationId);
  }

  /** Sends the property's configuration to the cell as a versioned template snapshot (P8). */
  private async applyConfiguration(operator: Operator, propertyId: string, correlationId: string) {
    const { org, property } = await this.run(async (c) => {
      const p = await this.propertyRow(c, propertyId);
      return { property: p, org: await this.organizationRow(c, p.organization_id) };
    });
    const started = new Date();
    const response = await this.cells.put(
      org.cell_id,
      `/v1/provisioning/organizations/${org.id}/properties/${property.id}/configuration-snapshot`,
      {
        template_code: 'cp.property_configuration',
        template_version: property.config_version,
        values: property.configuration,
        locked_keys: [],
      },
      correlationId,
    );
    await this.run(async (c) => {
      await this.recordRequest(
        c,
        operator,
        org.id,
        property.id,
        'configuration',
        response,
        correlationId,
        started,
      );
      if (response.errorCode === null) {
        await c.query<Record<string, unknown>>(
          `UPDATE cp.property_registration SET applied_config_version = GREATEST(applied_config_version, $2), last_error = NULL,
                  version = version + 1, updated_at = now(), updated_by = $3 WHERE id = $1`,
          [property.id, property.config_version, operator.subject],
        );
      } else {
        await c.query<Record<string, unknown>>(
          `UPDATE cp.property_registration SET last_error = $2, version = version + 1, updated_at = now(), updated_by = $3 WHERE id = $1`,
          [property.id, response.errorCode, operator.subject],
        );
      }
      await appendAudit(c, {
        actor: operator.subject,
        action:
          response.errorCode === null
            ? 'cp.property.configuration_applied'
            : 'cp.property.configuration_failed',
        entityType: 'property_registration',
        entityId: property.id,
        correlationId,
        payload: {
          config_version: property.config_version,
          http_status: response.status,
          error_code: response.errorCode,
        },
      });
    });
    return this.propertyDetail(property.id);
  }

  propertyDetail(propertyId: string) {
    return this.run(async (c) => {
      const p = await this.propertyRow(c, propertyId);
      const requests = await c.query<Record<string, unknown>>(
        `SELECT id, step, outcome, http_status, error_code, correlation_id, requested_by, started_at, completed_at
           FROM cp.provisioning_request WHERE property_id = $1 ORDER BY completed_at DESC LIMIT 50`,
        [propertyId],
      );
      return { property: propertyView(p), provisioning_requests: requests.rows };
    });
  }

  // ---------- Operator access ----------

  listOperators() {
    return this.run(async (c) => {
      const rows = await c.query<Record<string, unknown>>(
        'SELECT subject, display_name, permissions, status, version, updated_at, updated_by FROM cp.operator_grant ORDER BY subject',
      );
      return rows.rows;
    });
  }

  async putOperator(operator: Operator, subject: string, raw: unknown) {
    if (!/^[A-Za-z0-9@._:-]{1,200}$/.test(subject)) throw new RegistryError(400, 'subject_invalid');
    const input = parse(OperatorInput, raw);
    const permissions = [...new Set(input.permissions)];
    if (!permissions.every(isOperatorPermission))
      throw new RegistryError(400, 'permission_unknown');
    if (
      subject === operator.subject &&
      (input.status === 'revoked' || !permissions.includes('cp:operator:manage'))
    ) {
      throw new RegistryError(409, 'cannot_remove_own_operator_access');
    }
    return this.run(async (c) => {
      const before = await c.query<{ permissions: string[]; status: string }>(
        'SELECT permissions, status FROM cp.operator_grant WHERE subject = $1 FOR UPDATE',
        [subject],
      );
      const row = await c.query<Record<string, unknown>>(
        `INSERT INTO cp.operator_grant (subject, display_name, permissions, status, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (subject) DO UPDATE SET display_name = EXCLUDED.display_name, permissions = EXCLUDED.permissions,
           status = EXCLUDED.status, version = cp.operator_grant.version + 1, updated_at = now(), updated_by = EXCLUDED.updated_by
         RETURNING subject, display_name, permissions, status, version, updated_at, updated_by`,
        [subject, input.display_name, permissions, input.status, operator.subject],
      );
      await appendAudit(c, {
        actor: operator.subject,
        action: input.status === 'revoked' ? 'cp.operator.revoked' : 'cp.operator.granted',
        entityType: 'operator',
        entityId: subject,
        correlationId: randomUUID(),
        payload: {
          permissions: { before: before.rows[0]?.permissions ?? [], after: permissions },
          status: { before: before.rows[0]?.status ?? null, after: input.status },
        },
      });
      return row.rows[0];
    });
  }

  /** Resolves an authenticated subject's active grant (null: no Control Plane access). */
  async operatorFor(subject: string): Promise<Operator | null> {
    return this.run(async (c) => {
      const row = await c.query<{ display_name: string; permissions: string[] }>(
        "SELECT display_name, permissions FROM cp.operator_grant WHERE subject = $1 AND status = 'active'",
        [subject],
      );
      const r = row.rows[0];
      if (r === undefined) return null;
      return {
        subject,
        displayName: r.display_name,
        permissions: r.permissions.filter(isOperatorPermission),
      };
    });
  }

  // ---------- Audit ----------

  auditRecords(afterSequence: number, limit: number) {
    return this.run(async (c) => {
      const rows = await c.query<Record<string, unknown>>(
        `SELECT sequence, id, recorded_at, actor_subject, action, entity_type, entity_id, correlation_id, payload
           FROM cp.audit_record WHERE sequence < $1 ORDER BY sequence DESC LIMIT $2`,
        [
          afterSequence > 0 ? afterSequence : Number.MAX_SAFE_INTEGER,
          Math.min(Math.max(limit, 1), 200),
        ],
      );
      return rows.rows;
    });
  }

  verifyAudit() {
    return this.run((c) => verifyAuditChain(c));
  }

  // ---------- helpers ----------

  private async organizationRow(c: Queryable, id: string): Promise<OrganizationRow> {
    if (!isUuid(id)) throw new RegistryError(404, 'not_found');
    const row = await c.query<OrganizationRow>(
      'SELECT * FROM cp.customer_organization WHERE id = $1',
      [id],
    );
    const r = row.rows[0];
    if (r === undefined) throw new RegistryError(404, 'not_found');
    return r;
  }

  private async propertyRow(c: Queryable, id: string): Promise<PropertyRow> {
    if (!isUuid(id)) throw new RegistryError(404, 'not_found');
    const row = await c.query<PropertyRow>('SELECT * FROM cp.property_registration WHERE id = $1', [
      id,
    ]);
    const r = row.rows[0];
    if (r === undefined) throw new RegistryError(404, 'not_found');
    return r;
  }

  private async recordRequest(
    c: Queryable,
    operator: Operator,
    organizationId: string,
    propertyId: string | null,
    step: 'organization' | 'property' | 'configuration',
    response: CellResponse,
    correlationId: string,
    started: Date,
  ): Promise<void> {
    await c.query<Record<string, unknown>>(
      `INSERT INTO cp.provisioning_request (id, organization_id, property_id, step, outcome, http_status, error_code,
         correlation_id, requested_by, started_at, completed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
      [
        randomUUID(),
        organizationId,
        propertyId,
        step,
        response.errorCode === null ? 'succeeded' : 'failed',
        response.status === 0 ? null : response.status,
        response.errorCode,
        correlationId,
        operator.subject,
        started,
      ],
    );
  }
}

function invitationOf(response: CellResponse): { token: string; expires_at: string } | null {
  const invitation = response.body.first_administrator_invitation as
    { token?: unknown; expires_at?: unknown } | null | undefined;
  return invitation !== null &&
    invitation !== undefined &&
    typeof invitation.token === 'string' &&
    typeof invitation.expires_at === 'string'
    ? { token: invitation.token, expires_at: invitation.expires_at }
    : null;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new RegistryError(400, 'validation_failed');
  return result.data;
}
