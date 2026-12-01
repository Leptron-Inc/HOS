import { Body, Controller, Get, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { etag, parse, text, uuid, z } from '../../../kernel/public.js';
import { isAmount } from '../../../modules/inventory/public/index.js';
import { PlatformServices } from '../../platform-services.js';
import { idempotentRequest, requiredVersion, sendWrite } from '../http-helpers.js';
import { TenantRoute } from '../route-scope.js';

const amount = () =>
  z
    .string()
    .refine((v) => isAmount(v) && Number(v) > 0, 'a positive decimal with at most 4 decimals');
const Posting = z.strictObject({
  kind: z.enum(['charge', 'allowance']),
  description: text(200),
  amount: amount(),
  reason: text(500).nullable().default(null),
  business_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
    .optional(),
});
const Reverse = z.strictObject({ reason: text(500) });
const Transfer = z.strictObject({ to_folio_id: uuid(), reason: text(500) });

/** F1 API (module map F1: /v1/folios, /v1/folios/{id}/postings), property-scoped. */
@Controller('v1/organizations/:organizationId/properties/:propertyId')
export class FoliosController {
  constructor(private readonly services: PlatformServices) {}

  /** The reservation's folio (opened at check-in; due room nights are posted on read). */
  @Get('reservations/:reservationId/folio')
  @TenantRoute('property')
  async forReservation(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') reservationId: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const view = await this.services.folios.forReservation(propertyId, reservationId);
    response.setHeader('ETag', etag(view.version));
    return view;
  }

  @Get('folios/:folioId')
  @TenantRoute('property')
  async get(
    @Param('propertyId') propertyId: string,
    @Param('folioId') folioId: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const view = await this.services.folios.get(propertyId, folioId);
    response.setHeader('ETag', etag(view.version));
    return view;
  }

  @Post('folios/:folioId/postings')
  @TenantRoute('property')
  async post(
    @Param('propertyId') propertyId: string,
    @Param('folioId') folioId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return sendWrite(
      response,
      await this.services.folios.addPosting(
        propertyId,
        folioId,
        parse(Posting, body),
        idempotentRequest(request),
      ),
    );
  }

  @Post('folios/:folioId/postings/:postingId/reverse')
  @TenantRoute('property')
  async reverse(
    @Param('propertyId') propertyId: string,
    @Param('folioId') folioId: string,
    @Param('postingId') postingId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(Reverse, body);
    return sendWrite(
      response,
      await this.services.folios.reverse(
        propertyId,
        folioId,
        postingId,
        input.reason,
        idempotentRequest(request),
      ),
    );
  }

  @Post('folios/:folioId/postings/:postingId/transfer')
  @TenantRoute('property')
  async transfer(
    @Param('propertyId') propertyId: string,
    @Param('folioId') folioId: string,
    @Param('postingId') postingId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return sendWrite(
      response,
      await this.services.folios.transfer(
        propertyId,
        folioId,
        postingId,
        parse(Transfer, body),
        idempotentRequest(request),
      ),
    );
  }

  @Post('folios/:folioId/close')
  @TenantRoute('property')
  async close(
    @Param('propertyId') propertyId: string,
    @Param('folioId') folioId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const view = await this.services.folios.close(propertyId, folioId, requiredVersion(request));
    response.status(200).setHeader('ETag', etag(view.version));
    return view;
  }
}
