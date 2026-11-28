import { Body, Controller, Get, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { isUuid, parse, uuid, z } from '../../../kernel/public.js';
import { PlatformServices } from '../../platform-services.js';
import { idempotentRequest, queryString, requiredVersion, sendWrite } from '../http-helpers.js';
import { ProblemError } from '../problem.js';
import { TenantRoute } from '../route-scope.js';

const DataRequest = z.strictObject({
  request_type: z.enum(['access', 'erasure']),
  subject_type: z.enum(['user', 'guest']),
  subject_id: uuid(),
});

/** P7 API (module map P7: /v1/audit, /v1/data-requests). */
@Controller('v1/organizations/:organizationId')
export class SecurityController {
  constructor(private readonly services: PlatformServices) {}

  @Get('audit-records')
  @TenantRoute('organization')
  audit(@Req() request: Request) {
    const entityType = queryString(request, 'entity_type');
    const entityId = queryString(request, 'entity_id');
    const after = queryString(request, 'after_sequence');
    return this.services.security
      .auditRecords({
        entityType:
          entityType !== undefined && /^[a-z][a-z0-9_]{0,63}$/.test(entityType) ? entityType : null,
        entityId: entityId !== undefined && isUuid(entityId) ? entityId : null,
        afterSequence: after !== undefined && /^\d{1,15}$/.test(after) ? Number(after) : null,
        limit: queryString(request, 'limit'),
      })
      .then((data) => ({ data }));
  }

  @Get('audit-records/verification')
  @TenantRoute('organization')
  verification() {
    return this.services.security.verifyAuditChain();
  }

  @Post('data-requests')
  @TenantRoute('organization')
  async createDataRequest(
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(DataRequest, body);
    return sendWrite(
      response,
      await this.services.security.createDataRequest(
        {
          requestType: input.request_type,
          subjectType: input.subject_type,
          subjectId: input.subject_id,
        },
        idempotentRequest(request),
      ),
    );
  }

  @Get('data-requests/:requestId')
  @TenantRoute('organization')
  dataRequest(@Param('requestId') requestId: string) {
    return this.services.security.getDataRequest(requestId);
  }

  /** Review of an access request (closure item B): approve or reject, with If-Match. */
  @Post('data-requests/:requestId/approve')
  @TenantRoute('organization')
  @HttpCode(200)
  async approve(
    @Param('requestId') requestId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.review(requestId, 'approve', request, response);
  }

  @Post('data-requests/:requestId/reject')
  @TenantRoute('organization')
  @HttpCode(200)
  async reject(
    @Param('requestId') requestId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.review(requestId, 'reject', request, response);
  }

  /** The export of a completed access request: authorized, audited, integrity-checked, never cached. */
  @Get('data-requests/:requestId/export')
  @TenantRoute('organization')
  async exportContent(@Param('requestId') requestId: string, @Res() response: Response) {
    if (!isUuid(requestId)) throw new ProblemError('not_found');
    const file = await this.services.security.downloadExport(requestId);
    response
      .status(200)
      .setHeader('Content-Type', 'application/json; charset=utf-8')
      .setHeader('Content-Disposition', 'attachment; filename="data-export.json"')
      .setHeader('Cache-Control', 'no-store')
      .setHeader('Referrer-Policy', 'no-referrer')
      .setHeader('Digest', `sha-256=${Buffer.from(file.sha256, 'hex').toString('base64')}`)
      .send(file.content);
  }

  private async review(
    requestId: string,
    decision: 'approve' | 'reject',
    request: Request,
    response: Response,
  ) {
    if (!isUuid(requestId)) throw new ProblemError('not_found');
    const result = await this.services.security.reviewDataRequest(
      requestId,
      decision,
      requiredVersion(request),
    );
    response.setHeader('ETag', `"${result.version}"`);
    return result;
  }
}
