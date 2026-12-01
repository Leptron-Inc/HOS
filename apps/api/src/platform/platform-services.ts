import { hostname } from 'node:os';
import type pg from 'pg';
import { requireSettings, type AppConfig } from '../config/app-config.js';
import { SecurityEventWriter } from '../kernel/audit/security-event-writer.js';
import { SecurityLogReader } from '../kernel/audit/security-log-reader.js';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { S3Client } from '@aws-sdk/client-s3';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { awsClientOptions } from '../kernel/aws/client-options.js';
import { CloudWatchLogSink } from '../kernel/observability/cloudwatch-log-sink.js';
import { OtlpTraceExporter } from '../kernel/observability/otlp-trace-exporter.js';
import { S3DocumentStorage } from '../modules/documents/s3-document-storage.js';
import { AwsSecretStore } from '../modules/integration/aws-secret-store.js';
import { createPool, endPool } from '../kernel/database/pools.js';
import {
  IdempotencyStore,
  Logger,
  MetricsRegistry,
  TenantDatabase,
  TenantLookup,
} from '../kernel/public.js';
import {
  AuthorizationService,
  CredentialVerifier,
  definePlatformIdentity,
  IamService,
  configureMfaPolicy,
  PrincipalGrants,
} from '../modules/iam/public/index.js';
import { TenancyService } from '../modules/tenancy/public/index.js';
import { WorkflowService } from '../modules/workflow/public/index.js';
import { defineSubscription, type Subscription } from '../kernel/outbox/subscriptions.js';
import { ConfigurationService } from '../modules/configuration/public/index.js';
import { HoldService, InventoryService } from '../modules/inventory/public/index.js';
import { GuestService } from '../modules/crm/public/index.js';
import { CRM_MANIFEST, type CrmTables } from '../modules/crm/crm.manifest.js';
import { GuestCreated, GuestMerged } from '../modules/crm/public/index.js';
import { RESERVATION_EVENTS, ReservationService } from '../modules/reservation/public/index.js';
import { FolioService, PostingCreated, PostingReversed } from '../modules/folio/public/index.js';
import {
  HousekeepingService,
  InspectionCompleted,
  TaskCompleted,
} from '../modules/housekeeping/public/index.js';
import { ReportsService } from '../modules/reports/public/index.js';
import { FrontDeskService, NightAuditService } from '../modules/frontdesk/public/index.js';
import { REPORTS_MANIFEST, type ReportsTables } from '../modules/reports/reports.manifest.js';
import {
  HOUSEKEEPING_MANIFEST,
  type HousekeepingTables,
} from '../modules/housekeeping/housekeeping.manifest.js';
import { ReservationCheckedOut } from '../modules/reservation/public/index.js';
import { FOLIO_MANIFEST, type FolioTables } from '../modules/folio/folio.manifest.js';
import {
  PaymentCaptured,
  PaymentRefunded,
  PaymentService,
  TestPaymentProvider,
} from '../modules/payment/public/index.js';
import {
  RESERVATION_MANIFEST,
  type ReservationTables,
} from '../modules/reservation/reservation.manifest.js';
import {
  CONFIGURATION_MANIFEST,
  type ConfigurationTables,
} from '../modules/configuration/configuration.manifest.js';
import { PropertyProvisioned } from '../modules/tenancy/public/index.js';
import {
  DataRequestModuleCompleted,
  DataRequestReceived,
  SecurityService,
} from '../modules/security/public/index.js';
import { SECURITY_MANIFEST, type SecurityTables } from '../modules/security/security.manifest.js';
import { IAM_MANIFEST } from '../modules/iam/iam.manifest.js';
import {
  IntegrationService,
  LocalEncryptedSecretStore,
  OutboundHttp,
  UnavailableSecretStore,
  type SecretStore,
} from '../modules/integration/public/index.js';
import type { WebhookEndpoint } from '../kernel/database/tenant-lookup.js';
import { InvalidationListener } from '../kernel/cache/invalidation.js';
import {
  DocumentService,
  LocalEncryptedDocumentStorage,
  UnavailableDocumentStorage,
} from '../modules/documents/public/index.js';
import type { IamTables } from '../modules/iam/iam.tables.js';

/**
 * Composition root of one process (API or worker): the pools for its login roles, the kernel
 * services, and the module services wired through their public interfaces. Created once at
 * start-up; closed on shutdown.
 */
export type ProcessRole = 'api' | 'worker';

/** The provisioning identity's code-defined grant (CX-15): provisioning only. */
export const PROVISIONING_PERMISSIONS = ['tenant:provision'] as const;
/** The P2 invitation service identity: accepts invitations, nothing else. */
export const INVITATION_SERVICE = definePlatformIdentity('iam.invitation_acceptance', []);

export class PlatformServices {
  readonly logger: Logger;
  readonly metrics = new MetricsRegistry();
  readonly runtimePool: pg.Pool;
  readonly seclogPool: pg.Pool;
  readonly tenantDb: TenantDatabase;
  readonly tenantLookup: TenantLookup;
  readonly securityLog: SecurityEventWriter;
  readonly credentialVerifier: CredentialVerifier;
  /** H: CloudWatch Logs export and OTLP trace export, when configured. */
  readonly logExport: CloudWatchLogSink | undefined;
  readonly tracer: OtlpTraceExporter | undefined;
  /** Security-log operations interface (closure item D): API only, when configured. */
  readonly securityOpsVerifier: CredentialVerifier | undefined;
  readonly seclogReader: SecurityLogReader | undefined;
  readonly idempotency = new IdempotencyStore();
  readonly authorization: AuthorizationService;
  readonly tenancy: TenancyService;
  readonly iam: IamService;
  readonly workflow: WorkflowService;
  readonly configuration: ConfigurationService;
  readonly invalidation: InvalidationListener | undefined;
  private started = false;
  readonly security: SecurityService;
  readonly secretStore: SecretStore;
  readonly outboundHttp = new OutboundHttp();
  readonly integration: IntegrationService;
  readonly documents: DocumentService;
  readonly inventory: InventoryService;
  readonly holds: HoldService;
  readonly guests: GuestService;
  readonly reservations: ReservationService;
  readonly folios: FolioService;
  readonly payments: PaymentService;
  readonly housekeeping: HousekeepingService;
  readonly reports: ReportsService;
  readonly frontDesk: FrontDeskService;
  readonly nightAudit: NightAuditService;
  /** The local test payment provider (development and tests only; null in production). */
  readonly testPaymentProvider: TestPaymentProvider | null;
  private readonly extraPools: pg.Pool[] = [];

  constructor(
    readonly config: AppConfig,
    readonly role: ProcessRole,
  ) {
    requireSettings(
      config,
      role === 'api'
        ? ['cellId', 'seclogUrl', 'issuers']
        : ['cellId', 'seclogUrl', 'workerUrl', 'relayUrl'],
    );
    const stdout = { write: (line: string) => process.stdout.write(`${line}\n`) };
    this.logExport =
      config.aws.logs === null
        ? undefined
        : new CloudWatchLogSink(new CloudWatchLogsClient(awsClientOptions(config.aws)), {
            logGroup: config.aws.logs.group,
            logStream: `${config.aws.logs.stream}/${role}-${process.pid}`,
            fallback: stdout,
          });
    this.logger = new Logger(`hos-${role}`, config.logLevel, this.logExport ?? stdout);
    this.tracer =
      config.tracing.otlpTracesEndpoint === null
        ? undefined
        : new OtlpTraceExporter({
            endpoint: config.tracing.otlpTracesEndpoint,
            serviceName: `hos-${role}`,
            resourceAttributes: {
              'service.version': config.buildVersion,
              ...(config.cellId !== null ? { 'hos.cell_id': config.cellId } : {}),
            },
          });
    // Loss under pressure must be visible: export counters are read on each metrics scrape (P6).
    this.metrics.addCollector(() => {
      const logs = this.logExport?.stats();
      if (logs !== undefined) {
        for (const state of ['buffered', 'sent', 'dropped'] as const)
          this.metrics.set('hos_log_export_lines', { state }, logs[state]);
        this.metrics.set('hos_log_export_failed_batches', {}, logs.failedBatches);
      }
      const spans = this.tracer?.stats();
      if (spans !== undefined) {
        for (const state of ['queued', 'exported', 'dropped'] as const)
          this.metrics.set('hos_trace_export_spans', { state }, spans[state]);
        this.metrics.set('hos_trace_export_failed_batches', {}, spans.failedBatches);
      }
    });
    const pool = (url: string, name: string, max = config.database.poolMax) =>
      createPool({
        connectionString: url,
        max,
        connectTimeoutMs: config.database.connectTimeoutMs,
        statementTimeoutMs: config.database.statementTimeoutMs,
        applicationName: `${config.database.applicationName}-${name}`,
        onError: (error) =>
          this.logger.error('database_idle_client_error', { pool: name, error_class: error.name }),
      });
    this.runtimePool = pool(
      role === 'api' ? config.database.url : (config.database.workerUrl ?? ''),
      'runtime',
    );
    this.seclogPool = pool(config.database.seclogUrl ?? '', 'seclog', 2);
    this.tenantDb = new TenantDatabase(this.runtimePool, {
      lockTimeoutMs: config.database.lockTimeoutMs,
    });
    this.tenantLookup = new TenantLookup(this.runtimePool);
    this.securityLog = new SecurityEventWriter(this.seclogPool, {
      cellId: config.cellId ?? '',
      writerInstance: `${role}-${hostname()
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, '-')
        .slice(0, 40)}-${process.pid}`,
      aggregationWindowMs: config.security.seclogAggregationWindowMs,
      fidelityRefreshMs: config.security.seclogFidelityRefreshMs,
      onWriteFailure: (reason) => {
        // A failed security-log write never un-rejects a request; P6 raises an operational alert.
        this.metrics.increment('hos_security_log_write_failures_total', { reason });
        this.logger.error('security_log_write_failed', { reason });
      },
    });
    this.credentialVerifier = new CredentialVerifier(config.identity.issuers);
    // A separate verifier: security-operations tokens never authenticate on any tenant route.
    const ops = role === 'api' ? config.security.securityOps : null;
    this.securityOpsVerifier = ops === null ? undefined : new CredentialVerifier([ops.issuer]);
    this.seclogReader =
      ops === null || config.database.seclogReaderUrl === null
        ? undefined
        : new SecurityLogReader(this.openPool(config.database.seclogReaderUrl, 'seclog-reader', 2));
    this.tenancy = new TenancyService(this.tenantDb, this.idempotency);
    this.authorization = new AuthorizationService(
      this.tenantDb,
      (ctx, ids) => this.tenancy.activeDepartmentIds(ctx, ids),
      { cacheTtlMs: config.identity.grantsCacheTtlMs, cacheUsable: () => this.cacheUsable() },
    );
    configureMfaPolicy({ maxAgeSeconds: config.identity.mfaMaxAgeSeconds });
    this.iam = new IamService(this.tenantDb, this.idempotency, this.authorization);
    this.workflow = new WorkflowService(this.tenantDb, this.idempotency);
    this.configuration = new ConfigurationService(
      this.tenantDb,
      config.identity.configCacheTtlMs,
      () => this.cacheUsable(),
    );
    // CX-19 across instances: without the feed, caches are never used (always correct, slower).
    this.invalidation =
      config.database.invalidationUrl === null
        ? undefined
        : new InvalidationListener({
            connectionString: config.database.invalidationUrl,
            pollIntervalMs: config.identity.invalidationPollMs,
            staleAfterMs: config.identity.invalidationStaleAfterMs,
            overlapMs: config.identity.invalidationOverlapMs,
            logger: this.logger.child('invalidation'),
            metrics: this.metrics,
          });
    this.invalidation?.register('iam_grants', this.authorization);
    this.invalidation?.register('configuration', this.configuration);
    const storage = config.storage;
    this.secretStore =
      config.aws.secrets !== null
        ? new AwsSecretStore(
            new SecretsManagerClient(awsClientOptions(config.aws)),
            config.aws.secrets,
          )
        : storage.localSecretsDir !== null && storage.localSecretsKey !== null
          ? new LocalEncryptedSecretStore(storage.localSecretsDir, storage.localSecretsKey)
          : new UnavailableSecretStore(); // fail closed: no store configured
    this.integration = new IntegrationService(
      this.tenantDb,
      this.idempotency,
      this.secretStore,
      this.outboundHttp,
      storage.allowInsecureIntegrationHttp,
    );
    const documentStorage =
      config.aws.documents !== null
        ? new S3DocumentStorage(new S3Client(awsClientOptions(config.aws)), config.aws.documents)
        : storage.documentStorageDir !== null && storage.documentEncryptionKey !== null
          ? new LocalEncryptedDocumentStorage(
              storage.documentStorageDir,
              storage.documentEncryptionKey,
            )
          : new UnavailableDocumentStorage(); // fail closed: no storage configured
    // P7 access-request exports (closure item B): encrypted in the cell's document storage, bound to
    // the organization; each participant module supplies its exporter through its public service.
    this.security = new SecurityService(
      this.tenantDb,
      this.idempotency,
      documentStorage,
      [
        {
          module: 'iam',
          subjectTypes: ['user'],
          exportPage: (_type, subjectId, cursor) => this.iam.exportUserPage(subjectId, cursor),
        },
        {
          module: 'crm',
          subjectTypes: ['guest'],
          exportPage: (_type, subjectId) => this.guests.exportGuestPage(subjectId),
        },
      ],
      storage.dataExport,
    );
    this.documents = new DocumentService(
      this.tenantDb,
      this.idempotency,
      documentStorage,
      this.configuration,
      storage.documentMaxBytes,
    );
    this.inventory = new InventoryService(this.tenantDb, this.idempotency);
    this.holds = new HoldService(this.tenantDb, this.configuration);
    this.guests = new GuestService(this.tenantDb, this.idempotency, this.configuration);
    this.reservations = new ReservationService(
      this.tenantDb,
      this.inventory,
      this.holds,
      this.guests,
      this.configuration,
    );
    this.folios = new FolioService(this.tenantDb, this.idempotency, this.reservations);
    this.housekeeping = new HousekeepingService(this.tenantDb, this.inventory, this.reservations);
    this.frontDesk = new FrontDeskService(
      this.tenantDb,
      this.inventory,
      this.reservations,
      this.guests,
      this.folios,
      this.housekeeping,
    );
    this.reports = new ReportsService(
      this.tenantDb,
      this.idempotency,
      this.inventory,
      this.reservations,
      this.housekeeping,
      this.configuration,
    );
    // Provider-neutral M5 (D-011, U-008 open): real gateways are added as PaymentProvider adapters.
    // The local test provider is never available in production.
    this.testPaymentProvider = config.nodeEnv === 'production' ? null : new TestPaymentProvider();
    this.payments = new PaymentService(
      this.tenantDb,
      this.idempotency,
      this.folios,
      this.testPaymentProvider === null ? [] : [this.testPaymentProvider],
    );
    // The business day (TQ-04, option B): O1 owns it and B2 reads it, so reservations, folios,
    // payments and reports all trade on one date.
    this.nightAudit = new NightAuditService(
      this.tenantDb,
      this.idempotency,
      this.reservations,
      this.folios,
      this.payments,
      this.frontDesk,
    );
    this.reservations.useCalendar(this.nightAudit);
  }

  /** The provisioning identity holds exactly the provisioning permission, organization-wide (CX-15). */
  provisioningGrants(organizationId: string, actorId: string): PrincipalGrants {
    return new PrincipalGrants(
      organizationId,
      actorId,
      [{ permissions: new Set(PROVISIONING_PERMISSIONS), propertyId: null, departmentId: null }],
      { kind: 'machine' },
    );
  }

  /** P4 pre-tenant webhook endpoint lookup (C-21). */
  webhookLookup(endpointId: string): Promise<WebhookEndpoint | undefined> {
    return this.tenantLookup.webhookEndpoint(endpointId);
  }

  /** Event subscriptions of modules other than the workflow engine (wired by the worker). */
  /** Caches may serve entries only while the invalidation feed is fresh (bounded fallback). */
  cacheUsable(): boolean {
    return this.invalidation?.cacheUsable() ?? false;
  }

  /** Starts background listeners (the invalidation feed). Idempotent. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.logExport?.start();
    this.tracer?.start();
    this.securityLog.startFidelityRefresh();
    await this.invalidation?.start();
  }

  moduleSubscriptions(): readonly Subscription[] {
    return [
      defineSubscription<ConfigurationTables>({
        name: 'configuration.property_provisioned',
        manifest: CONFIGURATION_MANIFEST,
        events: [PropertyProvisioned],
        permissions: ['config:property:change'],
        handle: async (envelope, tx) => {
          const payload = envelope.payload as { property_id: string };
          await this.configuration.initializeProperty(tx, payload.property_id);
        },
      }),
      defineSubscription<IamTables>({
        name: 'iam.data_request_erasure',
        manifest: IAM_MANIFEST,
        events: [DataRequestReceived],
        permissions: ['iam:user:manage'],
        handle: async (envelope, tx) => {
          const payload = envelope.payload as {
            request_id: string;
            request_type: string;
            subject_type: string;
            subject_id: string;
          };
          // Access requests need an export path that does not exist yet; they stay 'received'.
          if (payload.request_type === 'erasure' && payload.subject_type === 'user') {
            await this.iam.eraseUserForRequest(tx, payload.request_id, payload.subject_id);
          }
        },
      }),
      defineSubscription<CrmTables>({
        name: 'crm.data_request_erasure',
        manifest: CRM_MANIFEST,
        events: [DataRequestReceived],
        permissions: ['crm:guest:write'],
        handle: async (envelope, tx) => {
          const payload = envelope.payload as {
            request_id: string;
            request_type: string;
            subject_type: string;
            subject_id: string;
          };
          if (payload.request_type === 'erasure' && payload.subject_type === 'guest') {
            await this.guests.eraseGuestForRequest(tx, payload.request_id, payload.subject_id);
          }
        },
      }),
      // B3 stay history: a read copy of each reservation's lifecycle (module map B3 "Consumes").
      defineSubscription<CrmTables>({
        name: 'crm.reservation_stays',
        manifest: CRM_MANIFEST,
        events: RESERVATION_EVENTS,
        permissions: ['crm:guest:write'],
        handle: async (envelope, tx) => {
          const p = envelope.payload as {
            reservation_id: string;
            guest_id: string;
            property_id: string;
            arrival: string;
            departure: string;
            status: string;
            version: number;
          };
          await this.guests.recordStay(tx, p);
        },
      }),
      // B2 follows guest merges (module map B2 "Consumes" crm.guest.merged).
      defineSubscription<ReservationTables>({
        name: 'reservation.guest_merged',
        manifest: RESERVATION_MANIFEST,
        events: [GuestMerged],
        permissions: ['reservation:modify'],
        handle: async (envelope, tx) => {
          const p = envelope.payload as { survivor_id: string; merged_id: string };
          await this.reservations.followGuestMerge(tx, p.merged_id, p.survivor_id);
        },
      }),
      // F1 records M5 payments and refunds on the folio (§6.1), idempotent by payment and refund ID.
      defineSubscription<FolioTables>({
        name: 'folio.payments',
        manifest: FOLIO_MANIFEST,
        events: [PaymentCaptured, PaymentRefunded],
        permissions: ['folio:read'],
        handle: async (envelope, tx) => {
          const p = envelope.payload as {
            payment_id: string;
            refund_id?: string;
            folio_id: string;
            method: string;
            amount: string;
            currency: string;
            business_date?: string;
          };
          const refund = envelope.type === 'payment.refunded';
          await this.folios.recordPaymentPosting(tx, {
            folio_id: p.folio_id,
            kind: refund ? 'refund' : 'payment',
            source_id: refund ? (p.refund_id ?? p.payment_id) : p.payment_id,
            amount: p.amount,
            currency: p.currency,
            description: refund
              ? `Refund (${p.method.replace('_', ' ')})`
              : `Payment (${p.method.replace('_', ' ')})`,
            business_date: p.business_date,
            occurred_at: envelope.occurred_at,
          });
        },
      }),
      // O2: a checked-out room becomes dirty with a checkout task (module map O2 "Consumes").
      defineSubscription<HousekeepingTables>({
        name: 'housekeeping.checkouts',
        manifest: HOUSEKEEPING_MANIFEST,
        events: [ReservationCheckedOut],
        permissions: ['housekeeping:task:assign'],
        handle: async (envelope, tx) => {
          const p = envelope.payload as {
            reservation_id: string;
            property_id: string;
            assigned_room_id?: string | null;
            business_date?: string;
          };
          await this.housekeeping.onCheckedOut(
            tx,
            {
              reservation_id: p.reservation_id,
              property_id: p.property_id,
              assigned_room_id: p.assigned_room_id ?? null,
            },
            p.business_date ?? envelope.occurred_at.slice(0, 10),
          );
        },
      }),
      // M9: read models built from events (module map M9 "Consumes"); never a source of truth (MM-10).
      defineSubscription<ReportsTables>({
        name: 'reports.stays',
        manifest: REPORTS_MANIFEST,
        events: RESERVATION_EVENTS,
        permissions: ['report:model:build'],
        handle: async (envelope, tx) => {
          await this.reports.onStay(
            tx,
            envelope.payload as Parameters<ReportsService['onStay']>[1],
          );
        },
      }),
      defineSubscription<ReportsTables>({
        name: 'reports.postings',
        manifest: REPORTS_MANIFEST,
        events: [PostingCreated, PostingReversed],
        permissions: ['report:model:build'],
        handle: async (envelope, tx) => {
          if (envelope.property_id === null) return;
          await this.reports.onPosting(
            tx,
            envelope.payload as Parameters<ReportsService['onPosting']>[1],
            envelope.property_id,
            envelope.occurred_at,
          );
        },
      }),
      defineSubscription<ReportsTables>({
        name: 'reports.payments',
        manifest: REPORTS_MANIFEST,
        events: [PaymentCaptured, PaymentRefunded],
        permissions: ['report:model:build'],
        handle: async (envelope, tx) => {
          if (envelope.property_id === null) return;
          await this.reports.onPayment(
            tx,
            envelope.event_id,
            envelope.type === 'payment.refunded' ? 'refunded' : 'captured',
            envelope.payload as Parameters<ReportsService['onPayment']>[3],
            envelope.property_id,
            envelope.occurred_at,
          );
        },
      }),
      defineSubscription<ReportsTables>({
        name: 'reports.housekeeping',
        manifest: REPORTS_MANIFEST,
        events: [TaskCompleted, InspectionCompleted],
        permissions: ['report:model:build'],
        handle: async (envelope, tx) => {
          if (envelope.property_id === null) return;
          const p = envelope.payload as { kind?: string; result?: 'approved' | 'rejected' };
          const completed = envelope.type === 'housekeeping.task.completed';
          await this.reports.onHousekeeping(
            tx,
            envelope.event_id,
            completed
              ? 'task_completed'
              : p.result === 'approved'
                ? 'inspection_approved'
                : 'inspection_rejected',
            completed ? (p.kind ?? null) : null,
            envelope.property_id,
            envelope.occurred_at,
          );
        },
      }),
      defineSubscription<ReportsTables>({
        name: 'reports.guests',
        manifest: REPORTS_MANIFEST,
        events: [GuestCreated],
        permissions: ['report:model:build'],
        handle: async (envelope, tx) => {
          await this.reports.onGuestCreated(
            tx,
            envelope.event_id,
            envelope.property_id,
            envelope.occurred_at,
          );
        },
      }),
      defineSubscription<SecurityTables>({
        name: 'security.data_request_completion',
        manifest: SECURITY_MANIFEST,
        events: [DataRequestModuleCompleted],
        permissions: ['compliance:data_request:process'],
        handle: async (envelope, tx) => {
          const payload = envelope.payload as { request_id: string; module: string };
          await this.security.recordModuleCompletion(tx, payload.request_id, payload.module);
        },
      }),
    ];
  }

  /** Opens an additional pool for another login role (worker relay, monitor). */
  openPool(url: string, name: string, max: number): pg.Pool {
    const pool = createPool({
      connectionString: url,
      max,
      connectTimeoutMs: this.config.database.connectTimeoutMs,
      statementTimeoutMs: this.config.database.statementTimeoutMs,
      applicationName: `${this.config.database.applicationName}-${name}`,
      onError: (error) =>
        this.logger.error('database_idle_client_error', { pool: name, error_class: error.name }),
    });
    this.extraPools.push(pool);
    return pool;
  }

  async close(): Promise<void> {
    await this.invalidation?.stop();
    await this.securityLog.close().catch(() => undefined);
    for (const pool of [this.runtimePool, this.seclogPool, ...this.extraPools]) await endPool(pool);
    await this.tracer?.shutdown();
    await this.logExport?.close();
  }
}
