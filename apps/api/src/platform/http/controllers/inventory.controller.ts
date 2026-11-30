import { Body, Controller, Get, Param, Patch, Post, Put, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  etag,
  parse,
  StateConflictError,
  text,
  uuid,
  ValidationError,
  z,
} from '../../../kernel/public.js';
import { requirePermission } from '../../../modules/iam/public/authorizer.js';
import { isAmount } from '../../../modules/inventory/public/index.js';
import { PlatformServices } from '../../platform-services.js';
import { idempotentRequest, queryString, requiredVersion, sendWrite } from '../http-helpers.js';
import { TenantRoute } from '../route-scope.js';

const date = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const code = () => z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,15}$/, 'A-Z, 0-9, _ or -, up to 16');
const status = z.enum(['active', 'inactive']);
const weekdays = () => z.array(z.number().int().min(0).max(6)).min(1).max(7);

const RoomTypeCreate = z.strictObject({
  code: code(),
  name: text(100),
  max_occupancy: z.number().int().min(1).max(50),
});
const RoomTypeUpdate = z.strictObject({
  name: text(100).optional(),
  max_occupancy: z.number().int().min(1).max(50).optional(),
  status: status.optional(),
});
const RoomCreate = z.strictObject({
  room_type_id: uuid(),
  number: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,15}$/),
  floor: text(20).nullable().default(null),
});
const RoomUpdate = z.strictObject({
  room_type_id: uuid().optional(),
  floor: text(20).nullable().optional(),
  status: status.optional(),
});
const InventoryTotal = z.strictObject({
  room_type_id: uuid(),
  from: date(),
  to: date(),
  total: z.number().int().min(0).max(10_000).nullable(),
});
const RatePlanCreate = z.strictObject({
  code: code(),
  name: text(100),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const RatePlanUpdate = z.strictObject({ name: text(100).optional(), status: status.optional() });
const Rates = z.strictObject({
  rate_plan_id: uuid(),
  room_type_id: uuid(),
  from: date(),
  to: date(),
  amount: z.string().refine(isAmount, 'a non-negative decimal with at most 4 decimals'),
  weekdays: weekdays().optional(),
});
const Restrictions = z.strictObject({
  rate_plan_id: uuid(),
  room_type_id: uuid(),
  from: date(),
  to: date(),
  min_stay: z.number().int().min(1).max(90).nullable().default(null),
  max_stay: z.number().int().min(1).max(90).nullable().default(null),
  closed_to_arrival: z.boolean().default(false),
  stop_sell: z.boolean().default(false),
  weekdays: weekdays().optional(),
});

/** B1 API (module map B1: room types, rooms, availability, rate plans, rates, restrictions). */
@Controller('v1/organizations/:organizationId/properties/:propertyId')
export class InventoryController {
  constructor(private readonly services: PlatformServices) {}

  @Get('room-types')
  @TenantRoute('property')
  async roomTypes(@Param('propertyId') propertyId: string) {
    return { data: await this.services.inventory.listRoomTypes(propertyId) };
  }

  @Post('room-types')
  @TenantRoute('property')
  async createRoomType(
    @Param('propertyId') propertyId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(RoomTypeCreate, body);
    return sendWrite(
      response,
      await this.services.inventory.createRoomType(propertyId, input, idempotentRequest(request)),
    );
  }

  @Patch('room-types/:roomTypeId')
  @TenantRoute('property')
  async updateRoomType(
    @Param('propertyId') propertyId: string,
    @Param('roomTypeId') roomTypeId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const view = await this.services.inventory.updateRoomType(
      propertyId,
      roomTypeId,
      requiredVersion(request),
      parse(RoomTypeUpdate, body),
    );
    response.setHeader('ETag', etag(view.version));
    return view;
  }

  @Get('rooms')
  @TenantRoute('property')
  async rooms(@Param('propertyId') propertyId: string, @Req() request: Request) {
    const roomTypeId = queryString(request, 'room_type_id') ?? null;
    if (roomTypeId !== null)
      parse(z.strictObject({ room_type_id: uuid() }), { room_type_id: roomTypeId });
    return { data: await this.services.inventory.listRooms(propertyId, roomTypeId) };
  }

  @Post('rooms')
  @TenantRoute('property')
  async createRoom(
    @Param('propertyId') propertyId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(RoomCreate, body);
    return sendWrite(
      response,
      await this.services.inventory.createRoom(propertyId, input, idempotentRequest(request)),
    );
  }

  @Patch('rooms/:roomId')
  @TenantRoute('property')
  async updateRoom(
    @Param('propertyId') propertyId: string,
    @Param('roomId') roomId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(RoomUpdate, body);
    // A room with a current or future stay assigned cannot leave the inventory or change type: the
    // guest would be left in a room the hotel no longer sells. B1 cannot see reservations (B2 depends
    // on B1), so the check is made here, after the caller is known to be allowed to change rooms.
    if (input.status === 'inactive' || input.room_type_id !== undefined) {
      requirePermission('inventory:room:write', { propertyId });
      if (await this.services.reservations.roomInUse(propertyId, roomId))
        throw new StateConflictError('inventory.room_in_use');
    }
    const view = await this.services.inventory.updateRoom(
      propertyId,
      roomId,
      requiredVersion(request),
      input,
    );
    response.setHeader('ETag', etag(view.version));
    return view;
  }

  @Put('inventory')
  @TenantRoute('property')
  inventory(@Param('propertyId') propertyId: string, @Body() body: unknown) {
    const input = parse(InventoryTotal, body);
    return this.services.inventory.setInventoryTotal(
      propertyId,
      input.room_type_id,
      input.from,
      input.to,
      input.total,
    );
  }

  @Get('availability')
  @TenantRoute('property')
  async availability(@Param('propertyId') propertyId: string, @Req() request: Request) {
    const query = parse(
      z.strictObject({
        arrival: date(),
        departure: date(),
        room_type_id: uuid().optional(),
        rate_plan_id: uuid().optional(),
      }),
      {
        arrival: queryString(request, 'arrival'),
        departure: queryString(request, 'departure'),
        ...(queryString(request, 'room_type_id') !== undefined
          ? { room_type_id: queryString(request, 'room_type_id') }
          : {}),
        ...(queryString(request, 'rate_plan_id') !== undefined
          ? { rate_plan_id: queryString(request, 'rate_plan_id') }
          : {}),
      },
    );
    return {
      data: await this.services.inventory.availability(propertyId, {
        arrival: query.arrival,
        departure: query.departure,
        roomTypeId: query.room_type_id ?? null,
        ratePlanId: query.rate_plan_id ?? null,
      }),
    };
  }

  @Get('rate-plans')
  @TenantRoute('property')
  async ratePlans(@Param('propertyId') propertyId: string) {
    return { data: await this.services.inventory.listRatePlans(propertyId) };
  }

  @Post('rate-plans')
  @TenantRoute('property')
  async createRatePlan(
    @Param('propertyId') propertyId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(RatePlanCreate, body);
    return sendWrite(
      response,
      await this.services.inventory.createRatePlan(propertyId, input, idempotentRequest(request)),
    );
  }

  @Patch('rate-plans/:ratePlanId')
  @TenantRoute('property')
  async updateRatePlan(
    @Param('propertyId') propertyId: string,
    @Param('ratePlanId') ratePlanId: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const view = await this.services.inventory.updateRatePlan(
      propertyId,
      ratePlanId,
      requiredVersion(request),
      parse(RatePlanUpdate, body),
    );
    response.setHeader('ETag', etag(view.version));
    return view;
  }

  @Put('rates')
  @TenantRoute('property')
  rates(@Param('propertyId') propertyId: string, @Body() body: unknown) {
    return this.services.inventory.setRates(propertyId, parse(Rates, body));
  }

  @Put('restrictions')
  @TenantRoute('property')
  restrictions(@Param('propertyId') propertyId: string, @Body() body: unknown) {
    const input = parse(Restrictions, body);
    if (input.min_stay !== null && input.max_stay !== null && input.min_stay > input.max_stay)
      throw new ValidationError([{ path: 'min_stay', message: 'must not exceed max_stay' }]);
    return this.services.inventory.setRestrictions(propertyId, input);
  }
}
