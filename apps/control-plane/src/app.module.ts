import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import type { ControlPlaneConfig } from './config.js';
import { RegistryService, type Run } from './domain/registry.service.js';
import { HealthController, RegistryController } from './http/controllers.js';
import { ErrorFilter } from './http/error.filter.js';
import { OperatorAuthGuard } from './http/operator-auth.guard.js';
import { CONTROL_PLANE_CONFIG } from './http/tokens.js';
import { CellClient } from './infrastructure/cell-client.js';

@Module({})
export class ControlPlaneModule {
  static forRoot(config: ControlPlaneConfig, run: Run): DynamicModule {
    return {
      module: ControlPlaneModule,
      controllers: [HealthController, RegistryController],
      providers: [
        { provide: CONTROL_PLANE_CONFIG, useValue: config },
        { provide: RegistryService, useValue: new RegistryService(run, new CellClient(config)) },
        { provide: APP_GUARD, useClass: OperatorAuthGuard },
        { provide: APP_FILTER, useClass: ErrorFilter },
      ],
    };
  }
}
