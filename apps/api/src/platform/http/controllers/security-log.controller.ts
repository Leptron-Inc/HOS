import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import {
  FIDELITY_MAX_SECONDS,
  FidelityRuleError,
  REASON_CODES,
  type LogAccessReason,
} from '../../../kernel/audit/security-event-writer.js';
import { SECURITY_EVENT_PAGE_MAX } from '../../../kernel/audit/security-log-reader.js';
import { parse, z } from '../../../kernel/public.js';
import { PlatformServices } from '../../platform-services.js';
import { queryString } from '../http-helpers.js';
import { ProblemError } from '../problem.js';
import { requestState } from '../request-state.js';
import { routeTemplate } from '../request-pipeline.interceptor.js';
import { SECURITY_LOG_UNREDACTED, SecurityOpsRoute } from '../route-scope.js';

const OUTCOMES = [
  'authn_failed',
  'context_missing',
  'tenant_unknown',
  'authz_denied',
  'context_mismatch',
  'fidelity_mode',
  'log_access',
] as const;

const EventsQuery = z.strictObject({
  after_sequence: z
    .string()
    .regex(/^\d{1,15}$/)
    .optional(),
  limit: z
    .string()
    .regex(/^\d{1,4}$/)
    .optional(),
  outcome: z.enum(OUTCOMES).optional(),
  reason: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
    .optional(),
  recorded_from: z.iso.datetime({ offset: true }).optional(),
  recorded_to: z.iso.datetime({ offset: true }).optional(),
});

const FidelityRuleBody = z
  .strictObject({
    source_address: z.union([z.ipv4(), z.ipv6()]).optional(),
    route_template: z
      .string()
      .regex(/^\/[A-Za-z0-9/:_.-]{0,299}$/)
      .optional(),
    claimed_tenant_id: z.uuid().optional(),
    duration_seconds: z.number().int().min(60).max(FIDELITY_MAX_SECONDS),
  })
  .refine(
    (v) =>
      v.source_address !== undefined ||
      v.route_template !== undefined ||
      v.claimed_tenant_id !== undefined,
    { message: 'a scope (source_address, route_template or claimed_tenant_id) is required' },
  );

/**
 * Security-log operations interface (closure item D; module map §7.2): cell-level, outside any
 * tenant. Reads are paginated by sequence, redacted by default, and each one is recorded in the log
 * before data is returned; if that record cannot be written, the read is refused (503).
 */
@Controller('v1/security-log')
export class SecurityLogController {
  constructor(private readonly services: PlatformServices) {}

  @Get('events')
  @SecurityOpsRoute('security_log:read')
  async events(@Req() request: Request) {
    const raw = Object.fromEntries(
      Object.keys(request.query).map((key) => [key, queryString(request, key)]),
    );
    const query = parse(EventsQuery, raw);
    if (
      query.reason !== undefined &&
      query.outcome !== undefined &&
      query.outcome in REASON_CODES &&
      !REASON_CODES[query.outcome as keyof typeof REASON_CODES].includes(query.reason)
    ) {
      return { data: [], next_after_sequence: null };
    }
    await this.recordRead(request, 'events_read');
    const page = await this.reader().events(
      {
        afterSequence: query.after_sequence === undefined ? 0 : Number(query.after_sequence),
        limit: Math.min(
          query.limit === undefined ? 100 : Number(query.limit),
          SECURITY_EVENT_PAGE_MAX,
        ),
        ...(query.outcome !== undefined ? { outcome: query.outcome } : {}),
        ...(query.reason !== undefined ? { reason: query.reason } : {}),
        ...(query.recorded_from !== undefined
          ? { recordedFrom: new Date(query.recorded_from) }
          : {}),
        ...(query.recorded_to !== undefined ? { recordedTo: new Date(query.recorded_to) } : {}),
      },
      this.unredacted(request),
    );
    return { data: page.items, next_after_sequence: page.nextAfterSequence };
  }

  @Get('verification')
  @SecurityOpsRoute('security_log:read')
  async verification(@Req() request: Request) {
    await this.recordRead(request, 'verification_read');
    return this.reader().verify();
  }

  @Get('fidelity-rules')
  @SecurityOpsRoute('security_log:read')
  async fidelityRules(@Req() request: Request) {
    await this.recordRead(request, 'rules_read');
    return { data: await this.reader().fidelityRules(this.unredacted(request)) };
  }

  @Post('fidelity-rules')
  @SecurityOpsRoute('security_log:fidelity')
  @HttpCode(201)
  async enableFidelity(@Body() body: unknown, @Req() request: Request) {
    const input = parse(FidelityRuleBody, body);
    try {
      const rule = await this.services.securityLog.enableFidelity(
        {
          ...(input.source_address !== undefined ? { sourceAddress: input.source_address } : {}),
          ...(input.route_template !== undefined ? { routeTemplate: input.route_template } : {}),
          ...(input.claimed_tenant_id !== undefined
            ? { claimedTenant: input.claimed_tenant_id }
            : {}),
        },
        input.duration_seconds,
        this.actor(request),
        requestState(request).requestId,
      );
      return {
        id: rule.id,
        source_address: rule.sourceAddress,
        route_template: rule.routeTemplate,
        claimed_tenant_id_untrusted: rule.claimedTenant,
        enabled_at: rule.enabledAt.toISOString(),
        enabled_until: rule.enabledUntil.toISOString(),
      };
    } catch (error) {
      if (error instanceof FidelityRuleError)
        throw new ProblemError('validation_failed', error.code);
      throw new ProblemError('unavailable');
    }
  }

  @Post('fidelity-rules/:ruleId/disable')
  @SecurityOpsRoute('security_log:fidelity')
  @HttpCode(200)
  async disableFidelity(@Param('ruleId') ruleId: string, @Req() request: Request) {
    let disabled: boolean;
    try {
      disabled = await this.services.securityLog.disableFidelity(
        ruleId,
        this.actor(request),
        requestState(request).requestId,
      );
    } catch {
      throw new ProblemError('unavailable');
    }
    if (!disabled) throw new ProblemError('not_found');
    return { id: ruleId, disabled: true };
  }

  private reader() {
    const reader = this.services.seclogReader;
    if (reader === undefined) throw new ProblemError('not_found'); // unreachable: the gate checks
    return reader;
  }

  private actor(request: Request) {
    const ops = requestState(request).securityOps;
    if (ops === undefined) throw new ProblemError('internal_error'); // unreachable: the gate sets it
    return { id: ops.actorId, realm: 'machine' } as const;
  }

  private unredacted(request: Request): boolean {
    return requestState(request).securityOps?.scopes.includes(SECURITY_LOG_UNREDACTED) === true;
  }

  /** Each read is recorded in the log first (map §7.2); no record, no data. */
  private async recordRead(request: Request, reason: LogAccessReason): Promise<void> {
    const recorded = await this.services.securityLog.recordAccess({
      reason,
      actor: this.actor(request),
      requestId: requestState(request).requestId,
      routeTemplate: routeTemplate(request),
      httpMethod: request.method,
      sourceAddress: request.socket.remoteAddress ?? null,
    });
    this.services.metrics.increment('hos_security_log_reads_total', {
      reason,
      recorded: String(recorded),
    });
    if (!recorded) throw new ProblemError('unavailable');
  }
}
