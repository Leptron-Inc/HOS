import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { RegistryService, type Operator } from '../domain/registry.service.js';
import { PublicRoute, RequirePermission, type OperatorRequest } from './operator-auth.guard.js';

const operatorOf = (request: OperatorRequest): Operator => {
  if (request.operator === undefined) throw new Error('operator missing'); // unreachable: the guard sets it
  return request.operator;
};

@Controller('health')
export class HealthController {
  constructor(private readonly registry: RegistryService) {}

  @Get('live')
  @PublicRoute()
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  @PublicRoute()
  async ready() {
    await this.registry.verifyAudit(); // reaches the database
    return { status: 'ready' };
  }
}

@Controller('v1')
export class RegistryController {
  constructor(private readonly registry: RegistryService) {}

  @Get('me')
  @RequirePermission('cp:customer:read')
  me(@Req() request: OperatorRequest) {
    const operator = operatorOf(request);
    return {
      subject: operator.subject,
      display_name: operator.displayName,
      permissions: operator.permissions,
    };
  }

  @Get('organizations')
  @RequirePermission('cp:customer:read')
  async organizations() {
    return { data: await this.registry.listOrganizations() };
  }

  @Post('organizations')
  @RequirePermission('cp:customer:manage')
  createOrganization(@Body() body: unknown, @Req() request: OperatorRequest) {
    return this.registry.createOrganization(operatorOf(request), body);
  }

  @Get('organizations/:id')
  @RequirePermission('cp:customer:read')
  organization(@Param('id') id: string) {
    return this.registry.getOrganization(id);
  }

  @Post('organizations/:id/provision')
  @RequirePermission('cp:customer:manage')
  @HttpCode(200)
  provisionOrganization(@Param('id') id: string, @Req() request: OperatorRequest) {
    return this.registry.provisionOrganization(operatorOf(request), id);
  }

  @Post('organizations/:id/properties')
  @RequirePermission('cp:property:provision')
  createProperty(@Param('id') id: string, @Body() body: unknown, @Req() request: OperatorRequest) {
    return this.registry.createProperty(operatorOf(request), id, body);
  }

  @Get('properties/:id')
  @RequirePermission('cp:customer:read')
  property(@Param('id') id: string) {
    return this.registry.propertyDetail(id);
  }

  @Post('properties/:id/provision')
  @RequirePermission('cp:property:provision')
  @HttpCode(200)
  provisionProperty(@Param('id') id: string, @Req() request: OperatorRequest) {
    return this.registry.provisionProperty(operatorOf(request), id);
  }

  @Patch('properties/:id/status')
  @RequirePermission('cp:property:provision')
  status(@Param('id') id: string, @Body() body: unknown, @Req() request: OperatorRequest) {
    return this.registry.setPropertyStatus(operatorOf(request), id, body);
  }

  @Put('properties/:id/configuration')
  @RequirePermission('cp:property:provision')
  configuration(@Param('id') id: string, @Body() body: unknown, @Req() request: OperatorRequest) {
    return this.registry.updateConfiguration(operatorOf(request), id, body);
  }

  @Get('operators')
  @RequirePermission('cp:operator:manage')
  async operators() {
    return { data: await this.registry.listOperators() };
  }

  @Put('operators/:subject')
  @RequirePermission('cp:operator:manage')
  putOperator(
    @Param('subject') subject: string,
    @Body() body: unknown,
    @Req() request: OperatorRequest,
  ) {
    return this.registry.putOperator(operatorOf(request), subject, body);
  }

  @Get('audit')
  @RequirePermission('cp:audit:read')
  async audit(@Query('before') before?: string, @Query('limit') limit?: string) {
    return {
      data: await this.registry.auditRecords(
        before !== undefined && /^\d{1,15}$/.test(before) ? Number(before) : 0,
        limit !== undefined && /^\d{1,3}$/.test(limit) ? Number(limit) : 50,
      ),
      verification: await this.registry.verifyAudit(),
    };
  }
}
