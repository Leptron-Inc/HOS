import { Body, Controller, Get, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { parse, text, z } from '../../../kernel/public.js';
import { isAmount } from '../../../modules/inventory/public/index.js';
import { PlatformServices } from '../../platform-services.js';
import { idempotentRequest, sendWrite } from '../http-helpers.js';
import { TenantRoute } from '../route-scope.js';

const amount = () =>
  z
    .string()
    .refine((v) => isAmount(v) && Number(v) > 0, 'a positive decimal with at most 4 decimals');
const Offline = z.strictObject({
  method: z.enum(['cash', 'card_terminal', 'bank_transfer']),
  amount: amount(),
  reference: text(100).nullable().default(null),
});
const Online = z.strictObject({
  amount: amount(),
  provider: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/),
});
const Complete = z.strictObject({
  proof: z
    .record(z.string().regex(/^[a-z_]{1,40}$/), z.string().max(500))
    .refine((v) => Object.keys(v).length <= 10),
});
const Refund = z.strictObject({ amount: amount(), reason: text(500) });

/** M5 API (module map M5: /v1/payments, /v1/refunds), property-scoped and attached to folios. */
@Controller('v1/organizations/:organizationId/properties/:propertyId')
export class PaymentsController {
  constructor(private readonly services: PlatformServices) {}

  @Get('folios/:folioId/payments')
  @TenantRoute('property')
  list(@Param('propertyId') propertyId: string, @Param('folioId') folioId: string) {
    return this.services.payments.listForFolio(propertyId, folioId);
  }

  @Post('folios/:folioId/payments')
  @TenantRoute('property')
  async offline(
    @Param('propertyId') propertyId: string,
    @Param('folioId') folioId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return sendWrite(
      response,
      await this.services.payments.recordOffline(
        propertyId,
        folioId,
        parse(Offline, body),
        idempotentRequest(request),
      ),
    );
  }

  @Post('folios/:folioId/online-payments')
  @TenantRoute('property')
  async online(
    @Param('propertyId') propertyId: string,
    @Param('folioId') folioId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return sendWrite(
      response,
      await this.services.payments.startOnline(
        propertyId,
        folioId,
        parse(Online, body),
        idempotentRequest(request),
      ),
    );
  }

  @Post('payments/:paymentId/complete')
  @TenantRoute('property')
  complete(
    @Param('propertyId') propertyId: string,
    @Param('paymentId') paymentId: string,
    @Body() body: unknown,
  ) {
    return this.services.payments.completeOnline(
      propertyId,
      paymentId,
      parse(Complete, body).proof,
    );
  }

  @Post('payments/:paymentId/refunds')
  @TenantRoute('property')
  async refund(
    @Param('propertyId') propertyId: string,
    @Param('paymentId') paymentId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return sendWrite(
      response,
      await this.services.payments.refund(
        propertyId,
        paymentId,
        parse(Refund, body),
        idempotentRequest(request),
      ),
    );
  }
}
