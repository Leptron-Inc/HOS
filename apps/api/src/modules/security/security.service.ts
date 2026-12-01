import {
  appendAudit,
  currentContext,
  etag,
  NotFoundError,
  pageLimit,
  publishEvent,
  uuidv7,
  StateConflictError,
  ValidationError,
  VersionConflictError,
  type IdempotencyStore,
  type IdempotentRequest,
  type Selectable,
  type TenantDatabase,
  type TenantTx,
  type WriteResult,
  listAuditRecords,
  verifyTenantAuditChain,
  type AuditRecordView,
  type ChainVerification,
} from '../../kernel/public.js';
import { createHash } from 'node:crypto';
import { requirePermission } from '../iam/public/authorizer.js';
import type { DocumentStorage } from '../documents/public/index.js';
import { SECURITY_MANIFEST, type SecurityTables } from './security.manifest.js';
import {
  DataRequestCompleted,
  DataRequestReceived,
  dataSubjectParticipants,
  type DataSubjectExporter,
} from './public/contracts.js';

type Row = Selectable<SecurityTables['app.sec_data_request']>;
export interface DataRequestView {
  readonly id: string;
  readonly request_type: string;
  readonly subject_type: string;
  readonly subject_id: string;
  readonly status: string;
  readonly required_modules: readonly string[];
  readonly completed_modules: readonly string[];
  readonly received_at: string;
  readonly completed_at: string | null;
  readonly reviewed_at: string | null;
  readonly failure_code: string | null;
  /** Access requests only: the export's availability, never its storage key. */
  readonly export: {
    readonly available: boolean;
    readonly size_bytes: number;
    readonly sha256: string;
    readonly expires_at: string;
    readonly purged_at: string | null;
  } | null;
  readonly version: number;
}
const view = (r: Row): DataRequestView => ({
  id: r.id,
  request_type: r.request_type,
  subject_type: r.subject_type,
  subject_id: r.subject_id,
  status: r.status,
  required_modules: r.required_modules,
  completed_modules: r.completed_modules,
  received_at: r.received_at.toISOString(),
  completed_at: r.completed_at?.toISOString() ?? null,
  reviewed_at: r.reviewed_at?.toISOString() ?? null,
  failure_code: r.failure_code,
  export:
    r.export_size_bytes === null || r.export_sha256 === null || r.export_expires_at === null
      ? null
      : {
          available: r.export_storage_key !== null && r.export_expires_at > new Date(),
          size_bytes: Number(r.export_size_bytes),
          sha256: r.export_sha256.toString('hex'),
          expires_at: r.export_expires_at.toISOString(),
          purged_at: r.export_purged_at?.toISOString() ?? null,
        },
  version: r.version,
});

export interface DataExportOptions {
  /** Upper bound of one export; larger exports fail with export_too_large (bounded memory). */
  readonly maxBytes: number;
  /** How long a completed export can be downloaded before it is purged. */
  readonly ttlSeconds: number;
  /** Lease of one fulfilment attempt; an expired lease lets another worker retry. */
  readonly leaseMs: number;
  readonly maxAttempts: number;
  /** Upper bound of pages read from one module (guards against a cursor that never ends). */
  readonly maxPagesPerModule: number;
}

export type FulfilmentOutcome = 'completed' | 'failed' | 'skipped' | 'lost_lease';

/** A permanent fulfilment failure: the request becomes 'failed' with this code. */
class ExportFailure extends Error {
  constructor(
    readonly code:
      'exporter_missing' | 'export_too_large' | 'export_unbounded' | 'attempts_exhausted',
  ) {
    super(code);
  }
}

/**
 * P7 services (module map P7): audit reads and chain verification for the tenant, and
 * data-protection requests (E-34: P7 receives and publishes; owning modules erase and report back).
 * Technical controls only: legal compliance is not claimed (retention values and the legal meaning of
 * data classes need legal input, E-27, E-31).
 */
export class SecurityService {
  constructor(
    private readonly db: TenantDatabase,
    private readonly idempotency: IdempotencyStore,
    private readonly storage: DocumentStorage,
    private readonly exporters: readonly DataSubjectExporter[],
    private readonly exportOptions: DataExportOptions,
  ) {}

  async auditRecords(filters: {
    entityType: string | null;
    entityId: string | null;
    afterSequence: number | null;
    limit?: string | undefined;
  }): Promise<AuditRecordView[]> {
    requirePermission('audit:read');
    return this.db.transaction<SecurityTables, AuditRecordView[]>(SECURITY_MANIFEST, (tx) =>
      listAuditRecords(tx, { ...filters, limit: pageLimit(filters.limit) }),
    );
  }

  async verifyAuditChain(): Promise<ChainVerification> {
    requirePermission('audit:read');
    return this.db.transaction<SecurityTables, ChainVerification>(SECURITY_MANIFEST, (tx) =>
      verifyTenantAuditChain(tx),
    );
  }

  async createDataRequest(
    input: { requestType: 'access' | 'erasure'; subjectType: 'user' | 'guest'; subjectId: string },
    request: IdempotentRequest,
  ): Promise<WriteResult> {
    requirePermission('compliance:data_request:process');
    const required = dataSubjectParticipants(input.subjectType);
    if (required.length === 0)
      throw new ValidationError([
        { path: 'subject_type', message: 'no module holds data for this subject type' },
      ]);
    const ctx = currentContext();
    return this.db.transaction<SecurityTables, WriteResult>(SECURITY_MANIFEST, (tx) =>
      this.idempotency.run(tx, SECURITY_MANIFEST, request, async () => {
        const id = uuidv7();
        const row = await tx.db
          .insertInto('app.sec_data_request')
          .values({
            id,
            organization_id: ctx.tenant.organizationId,
            request_type: input.requestType,
            subject_type: input.subjectType,
            subject_id: input.subjectId,
            status: input.requestType === 'erasure' ? 'processing' : 'received',
            required_modules: required,
            created_by: ctx.actor.id,
            updated_by: ctx.actor.id,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit(tx, id, 1, 'compliance.data_request.received', {
          request_type: { after: input.requestType },
          subject_type: { after: input.subjectType },
          subject_id: { after: input.subjectId },
          status: { after: row.status },
        });
        await publishEvent(tx, DataRequestReceived, {
          request_id: id,
          request_type: input.requestType,
          subject_type: input.subjectType,
          subject_id: input.subjectId,
        });
        return { status: 201, headers: { etag: etag(1) }, body: view(row) };
      }),
    );
  }

  async getDataRequest(id: string): Promise<DataRequestView> {
    requirePermission('compliance:data_request:read');
    return this.db.transaction<SecurityTables, DataRequestView>(SECURITY_MANIFEST, async (tx) => {
      const row = await tx.db
        .selectFrom('app.sec_data_request')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('id', '=', id)
        .executeTakeFirst();
      if (row === undefined) throw new NotFoundError();
      return view(row);
    });
  }

  /** Consumer handler: a participant module reports completion; the request completes when all have. */
  async recordModuleCompletion(
    tx: TenantTx<SecurityTables>,
    requestId: string,
    module: string,
  ): Promise<void> {
    const row = await tx.db
      .selectFrom('app.sec_data_request')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('id', '=', requestId)
      .forUpdate()
      .executeTakeFirst();
    if (
      row === undefined ||
      row.status === 'completed' ||
      !row.required_modules.includes(module) ||
      row.completed_modules.includes(module)
    )
      return;
    const completed = [...row.completed_modules, module].sort();
    const done = row.required_modules.every((m) => completed.includes(m));
    const updated = await tx.db
      .updateTable('app.sec_data_request')
      .set({
        completed_modules: completed,
        status: done ? 'completed' : row.status,
        completed_at: done ? new Date() : null,
        version: row.version + 1,
        updated_at: new Date(),
        updated_by: tx.context.actor.id,
      })
      .where('organization_id', '=', row.organization_id)
      .where('id', '=', row.id)
      .where('version', '=', row.version)
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(
      tx,
      row.id,
      updated.version,
      done ? 'compliance.data_request.completed' : 'compliance.data_request.module_completed',
      {
        completed_modules: { before: row.completed_modules, after: completed },
        status: { before: row.status, after: updated.status },
      },
    );
    if (done) await publishEvent(tx, DataRequestCompleted, { request_id: row.id });
  }

  // ---------- Access requests: review, fulfilment, download, expiry (closure item B) ----------

  /** Approves (or rejects) a received access request; only then may personal data be exported. */
  async reviewDataRequest(
    id: string,
    decision: 'approve' | 'reject',
    expectedVersion: number,
  ): Promise<DataRequestView> {
    requirePermission('compliance:data_request:approve');
    return this.db.transaction<SecurityTables, DataRequestView>(SECURITY_MANIFEST, async (tx) => {
      const row = await this.lockRequest(tx, id);
      if (row === undefined) throw new NotFoundError();
      if (row.version !== expectedVersion) throw new VersionConflictError(row.version);
      if (row.request_type !== 'access' || row.status !== 'received') {
        throw new StateConflictError('compliance.request_not_reviewable');
      }
      const status = decision === 'approve' ? 'approved' : 'rejected';
      const updated = await tx.db
        .updateTable('app.sec_data_request')
        .set({
          status,
          reviewed_by: tx.context.actor.id,
          reviewed_at: new Date(),
          version: row.version + 1,
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        })
        .where('organization_id', '=', row.organization_id)
        .where('id', '=', row.id)
        .where('version', '=', row.version)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(tx, row.id, updated.version, `compliance.data_request.${status}`, {
        status: { before: row.status, after: status },
        reviewed_by: { after: tx.context.actor.id },
      });
      return view(updated);
    });
  }

  /**
   * One fulfilment attempt of an approved access request (worker; export identity). Claims the
   * request with a lease, reads every required module through its exporter page by page (each page a
   * short transaction of that module), stores the encrypted export bound to the organization, and
   * only then marks the request completed in the same transaction as the export metadata.
   */
  async fulfilAccessRequest(id: string): Promise<FulfilmentOutcome> {
    requirePermission('compliance:data_request:process');
    const options = this.exportOptions;
    const claim = await this.db.transaction<SecurityTables, Row | 'skipped' | 'exhausted'>(
      SECURITY_MANIFEST,
      async (tx) => {
        const row = await this.lockRequest(tx, id);
        const now = new Date();
        if (
          row === undefined ||
          row.request_type !== 'access' ||
          !(
            row.status === 'approved' ||
            (row.status === 'processing' && (row.lease_until ?? now) <= now)
          )
        ) {
          return 'skipped';
        }
        if (row.attempts >= options.maxAttempts) return 'exhausted';
        const claimed = await tx.db
          .updateTable('app.sec_data_request')
          .set({
            status: 'processing',
            attempts: row.attempts + 1,
            lease_until: new Date(now.getTime() + options.leaseMs),
            version: row.version + 1,
            updated_at: now,
            updated_by: tx.context.actor.id,
          })
          .where('organization_id', '=', row.organization_id)
          .where('id', '=', row.id)
          .where('version', '=', row.version)
          .returningAll()
          .executeTakeFirstOrThrow();
        if (row.status === 'approved') {
          await this.audit(tx, row.id, claimed.version, 'compliance.data_request.processing', {
            status: { before: row.status, after: 'processing' },
          });
        }
        return claimed;
      },
    );
    if (claim === 'skipped') return 'skipped';
    if (claim === 'exhausted') {
      await this.failRequest(id, null, 'attempts_exhausted');
      return 'failed';
    }

    let content: Buffer;
    try {
      content = await this.buildExport(claim);
    } catch (error) {
      if (error instanceof ExportFailure) {
        await this.failRequest(id, claim.attempts, error.code);
        return 'failed';
      }
      throw error; // transient: the lease expires and another attempt runs (bounded by maxAttempts)
    }
    const digest = createHash('sha256').update(content).digest();
    const storageContext = { organizationId: claim.organization_id, propertyId: null };
    const key = await this.storage.put(storageContext, content);
    try {
      const outcome = await this.db.transaction<SecurityTables, FulfilmentOutcome>(
        SECURITY_MANIFEST,
        async (tx) => {
          const row = await this.lockRequest(tx, id);
          // Only the attempt that holds the lease may complete the request.
          if (row === undefined || row.status !== 'processing' || row.attempts !== claim.attempts) {
            return 'lost_lease';
          }
          const now = new Date();
          const expiresAt = new Date(now.getTime() + options.ttlSeconds * 1000);
          const updated = await tx.db
            .updateTable('app.sec_data_request')
            .set({
              status: 'completed',
              completed_at: now,
              completed_modules: [...row.required_modules].sort(),
              lease_until: null,
              export_storage_key: key,
              export_size_bytes: content.length,
              export_sha256: digest,
              export_expires_at: expiresAt,
              version: row.version + 1,
              updated_at: now,
              updated_by: tx.context.actor.id,
            })
            .where('organization_id', '=', row.organization_id)
            .where('id', '=', row.id)
            .where('version', '=', row.version)
            .returningAll()
            .executeTakeFirstOrThrow();
          await this.audit(tx, row.id, updated.version, 'compliance.data_request.completed', {
            status: { before: row.status, after: 'completed' },
            export_size_bytes: { after: content.length },
            export_sha256: { after: digest.toString('hex') },
            export_expires_at: { after: expiresAt.toISOString() },
          });
          await publishEvent(tx, DataRequestCompleted, { request_id: row.id });
          return 'completed';
        },
      );
      if (outcome !== 'completed')
        await this.storage.delete(storageContext, key).catch(() => undefined);
      return outcome;
    } catch (error) {
      await this.storage.delete(storageContext, key).catch(() => undefined);
      throw error;
    }
  }

  /** Streams nothing to the caller until authorized and audited; verifies integrity on the way out. */
  async downloadExport(id: string): Promise<{ content: Buffer; sha256: string }> {
    requirePermission('compliance:data_request:process');
    const row = await this.db.transaction<SecurityTables, Row>(SECURITY_MANIFEST, async (tx) => {
      const found = await tx.db
        .selectFrom('app.sec_data_request')
        .selectAll()
        .where('organization_id', '=', tx.context.tenant.organizationId)
        .where('id', '=', id)
        .executeTakeFirst();
      if (found === undefined || found.request_type !== 'access') throw new NotFoundError();
      if (found.status !== 'completed' || found.export_sha256 === null) {
        throw new StateConflictError('compliance.export_not_ready');
      }
      if (
        found.export_storage_key === null ||
        (found.export_expires_at ?? new Date(0)) <= new Date()
      ) {
        throw new StateConflictError('compliance.export_expired');
      }
      // Every download is audited (who, when, which export), in the same transaction as the check.
      await this.audit(tx, found.id, found.version, 'compliance.data_request.export_downloaded', {
        export_sha256: { after: found.export_sha256.toString('hex') },
      });
      return found;
    });
    const content = await this.storage.get(
      { organizationId: row.organization_id, propertyId: null },
      row.export_storage_key ?? '',
    );
    const digest = createHash('sha256').update(content).digest();
    if (row.export_sha256 === null || !digest.equals(row.export_sha256)) {
      throw new Error('export integrity check failed');
    }
    return { content, sha256: digest.toString('hex') };
  }

  /** Deletes an expired export's content and records the purge (worker; export identity). */
  async expireExport(id: string): Promise<boolean> {
    requirePermission('compliance:data_request:process');
    return this.db.transaction<SecurityTables, boolean>(SECURITY_MANIFEST, async (tx) => {
      const row = await this.lockRequest(tx, id);
      if (
        row === undefined ||
        row.export_storage_key === null ||
        (row.export_expires_at ?? new Date(8.64e15)) > new Date()
      ) {
        return false;
      }
      // Content first: if the transaction then fails, the next run deletes again (idempotent).
      await this.storage.delete(
        { organizationId: row.organization_id, propertyId: null },
        row.export_storage_key,
      );
      const now = new Date();
      const updated = await tx.db
        .updateTable('app.sec_data_request')
        .set({
          export_storage_key: null,
          export_purged_at: now,
          version: row.version + 1,
          updated_at: now,
          updated_by: tx.context.actor.id,
        })
        .where('organization_id', '=', row.organization_id)
        .where('id', '=', row.id)
        .where('version', '=', row.version)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(tx, row.id, updated.version, 'compliance.data_request.export_expired', {
        export_purged_at: { after: now.toISOString() },
      });
      return true;
    });
  }

  private lockRequest(tx: TenantTx<SecurityTables>, id: string): Promise<Row | undefined> {
    return tx.db
      .selectFrom('app.sec_data_request')
      .selectAll()
      .where('organization_id', '=', tx.context.tenant.organizationId)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
  }

  private async failRequest(id: string, attempts: number | null, code: string): Promise<void> {
    await this.db.transaction<SecurityTables, void>(SECURITY_MANIFEST, async (tx) => {
      const row = await this.lockRequest(tx, id);
      if (row === undefined || !(row.status === 'processing' || row.status === 'approved')) return;
      if (attempts !== null && row.attempts !== attempts) return; // another attempt holds the lease
      const updated = await tx.db
        .updateTable('app.sec_data_request')
        .set({
          status: 'failed',
          failure_code: code,
          lease_until: null,
          version: row.version + 1,
          updated_at: new Date(),
          updated_by: tx.context.actor.id,
        })
        .where('organization_id', '=', row.organization_id)
        .where('id', '=', row.id)
        .where('version', '=', row.version)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(tx, row.id, updated.version, 'compliance.data_request.failed', {
        status: { before: row.status, after: 'failed' },
        failure_code: { after: code },
      });
    });
  }

  /**
   * Builds the export document from every required module, bounded in size. Records are written as
   * they arrive; memory never exceeds maxBytes plus one page.
   */
  private async buildExport(request: Row): Promise<Buffer> {
    const options = this.exportOptions;
    const chunks: Buffer[] = [];
    let size = 0;
    const push = (text: string) => {
      const chunk = Buffer.from(text, 'utf8');
      size += chunk.length;
      if (size > options.maxBytes) throw new ExportFailure('export_too_large');
      chunks.push(chunk);
    };
    const exporters = request.required_modules.map((module) => {
      const exporter = this.exporters.find(
        (e) => e.module === module && e.subjectTypes.includes(request.subject_type),
      );
      if (exporter === undefined) throw new ExportFailure('exporter_missing');
      return exporter;
    });
    push(
      `{"format":"hos.data_export.v1","request_id":${JSON.stringify(request.id)},` +
        `"organization_id":${JSON.stringify(request.organization_id)},` +
        `"subject_type":${JSON.stringify(request.subject_type)},"subject_id":${JSON.stringify(request.subject_id)},` +
        `"generated_at":${JSON.stringify(new Date().toISOString())},"modules":{`,
    );
    for (const [index, exporter] of exporters.entries()) {
      push(`${index === 0 ? '' : ','}${JSON.stringify(exporter.module)}:[`);
      let cursor: string | null = null;
      let first = true;
      for (let page = 0; ; page += 1) {
        if (page >= options.maxPagesPerModule) throw new ExportFailure('export_unbounded');
        const result = await exporter.exportPage(request.subject_type, request.subject_id, cursor);
        for (const record of result.records) {
          push(`${first ? '' : ','}${JSON.stringify(record)}`);
          first = false;
        }
        if (result.next === null) break;
        cursor = result.next;
      }
      push(']');
    }
    push('}}');
    return Buffer.concat(chunks, size);
  }

  private audit(
    tx: TenantTx<SecurityTables>,
    id: string,
    version: number,
    action: string,
    changes: Record<string, { before?: unknown; after?: unknown }>,
  ): Promise<string> {
    return appendAudit(tx, SECURITY_MANIFEST, {
      table: 'app.sec_data_request',
      action,
      entityType: 'data_request',
      entityId: id,
      entityVersion: version,
      changes,
    });
  }
}
