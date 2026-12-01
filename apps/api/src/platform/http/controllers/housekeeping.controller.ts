import { Body, Controller, Get, Param, Post, Put, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { etag, parse, text, uuid, z } from '../../../kernel/public.js';
import { PlatformServices } from '../../platform-services.js';
import { queryString, requiredVersion } from '../http-helpers.js';
import { TenantRoute } from '../route-scope.js';

const date = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const Status = z.strictObject({ status: z.enum(['dirty', 'clean', 'inspected']) });
const Task = z.strictObject({
  room_id: uuid(),
  kind: z.enum(['checkout', 'stayover', 'deep_clean']),
  business_date: date(),
  notes: text(1000).nullable().default(null),
  assigned_to: uuid().nullable().default(null),
});
const Assign = z.strictObject({ assigned_to: uuid().nullable() });
const Complete = z.strictObject({ notes: text(1000).nullable().default(null) });
const Inspect = z.strictObject({
  result: z.enum(['approved', 'rejected']),
  notes: text(1000).nullable().default(null),
});
const Item = z.strictObject({
  room_id: uuid().nullable().default(null),
  location: text(100).nullable().default(null),
  description: text(500),
});
const Resolve = z.strictObject({ outcome: z.enum(['returned', 'disposed']), note: text(500) });

/** O2 API (module map O2: room status, housekeeping tasks, lost and found), property-scoped. */
@Controller('v1/organizations/:organizationId/properties/:propertyId')
export class HousekeepingController {
  constructor(private readonly services: PlatformServices) {}

  @Get('housekeeping/board')
  @TenantRoute('property')
  board(@Param('propertyId') propertyId: string, @Req() request: Request) {
    const q = parse(z.strictObject({ date: date() }), { date: queryString(request, 'date') });
    return this.services.housekeeping.board(propertyId, q.date);
  }

  @Get('housekeeping/my-tasks')
  @TenantRoute('property')
  async myTasks(@Param('propertyId') propertyId: string) {
    return { data: await this.services.housekeeping.myTasks(propertyId) };
  }

  @Put('housekeeping/room-status/:roomId')
  @TenantRoute('property')
  roomStatus(
    @Param('propertyId') propertyId: string,
    @Param('roomId') roomId: string,
    @Body() body: unknown,
  ) {
    parse(z.strictObject({ room_id: uuid() }), { room_id: roomId });
    return this.services.housekeeping.setRoomStatus(propertyId, roomId, parse(Status, body).status);
  }

  @Post('housekeeping/tasks')
  @TenantRoute('property')
  createTask(
    @Param('propertyId') propertyId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.status(201);
    return this.services.housekeeping.createTask(propertyId, parse(Task, body));
  }

  @Post('housekeeping/stayover-tasks')
  @TenantRoute('property')
  stayovers(@Param('propertyId') propertyId: string, @Body() body: unknown) {
    const input = parse(z.strictObject({ date: date() }), body);
    return this.services.housekeeping.generateStayovers(propertyId, input.date);
  }

  @Post('housekeeping/tasks/:taskId/assign')
  @TenantRoute('property')
  assign(
    @Param('propertyId') p: string,
    @Param('taskId') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(Assign, body);
    return this.respond(
      response,
      this.services.housekeeping.assign(p, id, requiredVersion(request), input.assigned_to),
    );
  }

  @Post('housekeeping/tasks/:taskId/start')
  @TenantRoute('property')
  start(
    @Param('propertyId') p: string,
    @Param('taskId') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.respond(
      response,
      this.services.housekeeping.start(p, id, requiredVersion(request)),
    );
  }

  @Post('housekeeping/tasks/:taskId/complete')
  @TenantRoute('property')
  complete(
    @Param('propertyId') p: string,
    @Param('taskId') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(Complete, body ?? {});
    return this.respond(
      response,
      this.services.housekeeping.complete(p, id, requiredVersion(request), input.notes),
    );
  }

  @Post('housekeeping/tasks/:taskId/inspect')
  @TenantRoute('property')
  inspect(
    @Param('propertyId') p: string,
    @Param('taskId') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(Inspect, body);
    return this.respond(
      response,
      this.services.housekeeping.inspect(
        p,
        id,
        requiredVersion(request),
        input.result,
        input.notes,
      ),
    );
  }

  @Post('housekeeping/tasks/:taskId/cancel')
  @TenantRoute('property')
  cancel(
    @Param('propertyId') p: string,
    @Param('taskId') id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.respond(
      response,
      this.services.housekeeping.cancel(p, id, requiredVersion(request)),
    );
  }

  @Get('lost-and-found')
  @TenantRoute('property')
  async items(@Param('propertyId') propertyId: string, @Req() request: Request) {
    const status = queryString(request, 'status');
    const q = parse(
      z.strictObject({ status: z.enum(['stored', 'returned', 'disposed']).optional() }),
      status !== undefined ? { status } : {},
    );
    return { data: await this.services.housekeeping.listLostItems(propertyId, q.status ?? null) };
  }

  @Post('lost-and-found')
  @TenantRoute('property')
  logItem(
    @Param('propertyId') propertyId: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    response.status(201);
    return this.services.housekeeping.logLostItem(propertyId, parse(Item, body));
  }

  @Post('lost-and-found/:itemId/resolve')
  @TenantRoute('property')
  resolve(
    @Param('propertyId') p: string,
    @Param('itemId') id: string,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const input = parse(Resolve, body);
    return this.respond(
      response,
      this.services.housekeeping.resolveLostItem(
        p,
        id,
        requiredVersion(request),
        input.outcome,
        input.note,
      ),
    );
  }

  private async respond<T extends { version: number }>(
    response: Response,
    work: Promise<T>,
  ): Promise<T> {
    const view = await work;
    response.status(200).setHeader('ETag', etag(view.version));
    return view;
  }
}
