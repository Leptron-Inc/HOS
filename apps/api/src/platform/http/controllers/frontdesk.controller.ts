import { Body, Controller, Get, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { etag, parse, text, uuid, z } from '../../../kernel/public.js';
import { PlatformServices } from '../../platform-services.js';
import { GuestCreate } from './guests.controller.js';
import { idempotentRequest, requiredVersion, sendWrite } from '../http-helpers.js';
import { TenantRoute } from '../route-scope.js';

const date = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const Day = z.strictObject({ date: date().optional() });
const Range = z.strictObject({ from: date(), to: date() });
const CloseDay = z.strictObject({
  business_date: date(),
  mark_no_shows: z.boolean().default(false),
  /** Blocking findings the caller closes over anyway (needs the override permission), each with a reason. */
  overrides: z
    .array(z.strictObject({ code: z.string().min(1).max(60), reason: text(500) }))
    .max(20)
    .default([]),
});
const Registration = z.strictObject({
  id_document_type: z.enum(['passport', 'national_id', 'driving_licence', 'other']),
  id_verified: z.boolean(),
});
const CheckIn = z.strictObject({
  accept_room_not_ready: z.boolean().default(false),
  reason: text(200).nullable().default(null),
});
const CheckOut = z.strictObject({ balance_exception_reason: text(200).nullable().default(null) });
const Move = z.strictObject({ room_id: uuid(), reason: text(200) });
const WalkIn = z.strictObject({
  guest: z.union([z.strictObject({ guest_id: uuid() }), z.strictObject({ new: GuestCreate })]),
  room_type_id: uuid(),
  rate_plan_id: uuid(),
  nights: z.number().int().min(1).max(30),
  adults: z.number().int().min(1).max(50),
  children: z.number().int().min(0).max(50).default(0),
  room_id: uuid().nullable().default(null),
  check_in: z.boolean().default(true),
  accept_room_not_ready: z.boolean().default(false),
  reason: text(200).nullable().default(null),
});

/** O1 API (module map O1: /front-desk/arrivals, /departures, /in-house, plus stay actions), property-scoped. */
@Controller('v1/organizations/:organizationId/properties/:propertyId/front-desk')
export class FrontDeskController {
  constructor(private readonly services: PlatformServices) {}

  /** Night audit (TQ-04): the business date, its checklist and the history of day closes. */
  @Get('night-audit')
  @TenantRoute('property')
  nightAudit(@Param('propertyId') propertyId: string) {
    return this.services.nightAudit.status(propertyId);
  }

  @Get('night-audit/days')
  @TenantRoute('property')
  async nightAuditDays(@Param('propertyId') propertyId: string) {
    return { data: await this.services.nightAudit.history(propertyId) };
  }

  /** Every audit execution (completed, failed with its error, running). */
  @Get('night-audit/runs')
  @TenantRoute('property')
  async nightAuditRuns(@Param('propertyId') propertyId: string) {
    return { data: await this.services.nightAudit.runs(propertyId) };
  }

  /** The closed day's snapshot, with its integrity checks. */
  @Get('night-audit/days/:date/snapshot')
  @TenantRoute('property')
  nightAuditSnapshot(@Param('propertyId') propertyId: string, @Param('date') day: string) {
    return this.services.nightAudit.snapshot(propertyId, parse(date(), day));
  }

  @Post('night-audit/close')
  @TenantRoute('property')
  async closeDay(
    @Param('propertyId') propertyId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(CloseDay, body);
    return sendWrite(
      response,
      await this.services.nightAudit.close(
        propertyId,
        {
          businessDate: input.business_date,
          markNoShows: input.mark_no_shows,
          overrides: input.overrides,
        },
        idempotentRequest(request),
      ),
    );
  }

  @Get('arrivals')
  @TenantRoute('property')
  arrivals(@Param('propertyId') propertyId: string, @Query() query: unknown) {
    return this.services.frontDesk.list(propertyId, 'arrivals', parse(Day, query).date ?? null);
  }

  @Get('departures')
  @TenantRoute('property')
  departures(@Param('propertyId') propertyId: string, @Query() query: unknown) {
    return this.services.frontDesk.list(propertyId, 'departures', parse(Day, query).date ?? null);
  }

  @Get('in-house')
  @TenantRoute('property')
  inHouse(@Param('propertyId') propertyId: string) {
    return this.services.frontDesk.list(propertyId, 'in_house', null);
  }

  @Get('exceptions')
  @TenantRoute('property')
  async exceptions(@Param('propertyId') propertyId: string, @Query() query: unknown) {
    const q = parse(Range, query);
    return { data: await this.services.frontDesk.exceptions(propertyId, q.from, q.to) };
  }

  @Get('stays/:reservationId')
  @TenantRoute('property')
  async stay(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    parse(z.strictObject({ id: uuid() }), { id });
    const card = await this.services.frontDesk.stay(propertyId, id);
    response.setHeader('ETag', etag(card.stay.version));
    return card;
  }

  @Put('stays/:reservationId/registration')
  @TenantRoute('property')
  registration(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Body() body: unknown,
  ) {
    parse(z.strictObject({ id: uuid() }), { id });
    return this.services.frontDesk.registration(propertyId, id, parse(Registration, body));
  }

  @Post('stays/:reservationId/check-in')
  @TenantRoute('property')
  async checkIn(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    parse(z.strictObject({ id: uuid() }), { id });
    const view = await this.services.frontDesk.checkIn(
      propertyId,
      id,
      requiredVersion(request),
      parse(CheckIn, body ?? {}),
    );
    response.status(200).setHeader('ETag', etag(view.version));
    return view;
  }

  @Post('stays/:reservationId/check-out')
  @TenantRoute('property')
  async checkOut(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    parse(z.strictObject({ id: uuid() }), { id });
    const view = await this.services.frontDesk.checkOut(
      propertyId,
      id,
      requiredVersion(request),
      parse(CheckOut, body ?? {}),
    );
    response.status(200).setHeader('ETag', etag(view.version));
    return view;
  }

  @Post('stays/:reservationId/room-move')
  @TenantRoute('property')
  async roomMove(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    parse(z.strictObject({ id: uuid() }), { id });
    const input = parse(Move, body);
    const result = await this.services.frontDesk.moveRoom(
      propertyId,
      id,
      requiredVersion(request),
      input.room_id,
      input.reason,
    );
    response.status(200).setHeader('ETag', etag(result.reservation.version));
    return result;
  }

  @Post('walk-ins')
  @TenantRoute('property')
  async walkIn(
    @Param('propertyId') propertyId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.services.frontDesk.walkIn(
      propertyId,
      parse(WalkIn, body),
      idempotentRequest(request),
    );
    response.status(201).setHeader('ETag', etag(result.reservation.version));
    return result;
  }
}
