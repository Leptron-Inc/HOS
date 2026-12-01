import { Body, Controller, Get, Param, Patch, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { etag, parse, text, uuid, z } from '../../../kernel/public.js';
import { PlatformServices } from '../../platform-services.js';
import { idempotentRequest, queryString, requiredVersion, sendWrite } from '../http-helpers.js';
import { TenantRoute } from '../route-scope.js';

const date = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const STATUSES = [
  'pending',
  'confirmed',
  'in_house',
  'checked_out',
  'cancelled',
  'no_show',
  'failed',
  'requires_review',
] as const;

const Create = z
  .strictObject({
    guest_id: uuid(),
    room_type_id: uuid(),
    rate_plan_id: uuid(),
    arrival: date(),
    departure: date(),
    adults: z.number().int().min(1).max(50),
    children: z.number().int().min(0).max(50).default(0),
    source: z.enum(['walk_in', 'phone', 'email', 'direct']),
    notes: text(2000).nullable().default(null),
    backdated_reason: text(200, 3).nullable().default(null),
  })
  .refine((v) => v.departure > v.arrival, {
    message: 'departure must be after arrival',
    path: ['departure'],
  });
const Modify = z.strictObject({
  arrival: date().optional(),
  departure: date().optional(),
  room_type_id: uuid().optional(),
  rate_plan_id: uuid().optional(),
  adults: z.number().int().min(1).max(50).optional(),
  children: z.number().int().min(0).max(50).optional(),
  guest_id: uuid().optional(),
  notes: text(2000).nullable().optional(),
});
const Assign = z.strictObject({ room_id: uuid() });

/** B2 API (module map B2: /v1/reservations, check-in, check-out, room assignment) and the O1 front-desk lists. */
@Controller('v1/organizations/:organizationId/properties/:propertyId')
export class ReservationsController {
  constructor(private readonly services: PlatformServices) {}

  @Get('reservations')
  @TenantRoute('property')
  async list(@Param('propertyId') propertyId: string, @Req() request: Request) {
    const q = parse(
      z.strictObject({
        status: z.enum(STATUSES).optional(),
        arrival: date().optional(),
        departure: date().optional(),
        guest_id: uuid().optional(),
      }),
      Object.fromEntries(
        ['status', 'arrival', 'departure', 'guest_id']
          .map((name) => [name, queryString(request, name)])
          .filter(([, v]) => v !== undefined),
      ),
    );
    return {
      data: await this.services.reservations.list(propertyId, {
        status: q.status ?? null,
        arrival: q.arrival ?? null,
        departure: q.departure ?? null,
        guestId: q.guest_id ?? null,
      }),
    };
  }

  @Post('reservations')
  @TenantRoute('property')
  async create(
    @Param('propertyId') propertyId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(Create, body);
    return sendWrite(
      response,
      await this.services.reservations.create(propertyId, input, idempotentRequest(request)),
    );
  }

  @Get('reservations/:reservationId')
  @TenantRoute('property')
  async get(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const view = await this.services.reservations.get(propertyId, id);
    response.setHeader('ETag', etag(view.version));
    return view;
  }

  @Patch('reservations/:reservationId')
  @TenantRoute('property')
  async modify(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const view = await this.services.reservations.modify(
      propertyId,
      id,
      requiredVersion(request),
      parse(Modify, body),
    );
    response.setHeader('ETag', etag(view.version));
    return view;
  }

  @Post('reservations/:reservationId/cancel')
  @TenantRoute('property')
  async cancel(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.respond(
      response,
      await this.services.reservations.cancel(propertyId, id, requiredVersion(request)),
    );
  }

  @Post('reservations/:reservationId/no-show')
  @TenantRoute('property')
  async noShow(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.respond(
      response,
      await this.services.reservations.noShow(propertyId, id, requiredVersion(request)),
    );
  }

  @Post('reservations/:reservationId/room-assignment')
  @TenantRoute('property')
  async assign(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(Assign, body);
    return this.respond(
      response,
      await this.services.reservations.assignRoom(
        propertyId,
        id,
        requiredVersion(request),
        input.room_id,
      ),
    );
  }

  @Get('reservations/:reservationId/available-rooms')
  @TenantRoute('property')
  async availableRooms(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
  ) {
    return { data: await this.services.reservations.availableRooms(propertyId, id) };
  }

  @Post('reservations/:reservationId/check-in')
  @TenantRoute('property')
  async checkIn(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.respond(
      response,
      await this.services.reservations.checkIn(propertyId, id, requiredVersion(request)),
    );
  }

  @Post('reservations/:reservationId/check-out')
  @TenantRoute('property')
  async checkOut(
    @Param('propertyId') propertyId: string,
    @Param('reservationId') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.respond(
      response,
      await this.services.reservations.checkOut(propertyId, id, requiredVersion(request)),
    );
  }

  @Get('front-desk')
  @TenantRoute('property')
  frontDesk(@Param('propertyId') propertyId: string, @Req() request: Request) {
    const q = parse(
      z.strictObject({ date: date().optional() }),
      queryString(request, 'date') !== undefined ? { date: queryString(request, 'date') } : {},
    );
    return this.services.reservations.frontDesk(propertyId, q.date ?? null);
  }

  private respond(response: Response, view: { version: number }) {
    response.status(200).setHeader('ETag', etag(view.version));
    return view;
  }
}
