import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { Express } from 'express';
import { ControlPlaneModule } from './app.module.js';
import { loadConfig } from './config.js';
import { createPool, transaction } from './infrastructure/database.js';

/** Leptron Control Plane API (C1, C2 minimal): a separate process and database from every cell. */
async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl, 'hos-control-plane');
  const app = await NestFactory.create(
    ControlPlaneModule.forRoot(config, (work) => transaction(pool, work)),
    { logger: ['error', 'warn'] },
  );
  (app.getHttpAdapter().getInstance() as Express).disable('x-powered-by');
  await app.listen(config.port, config.host);
  process.stdout.write(
    `HOS Control Plane (${config.nodeEnv}) listening on http://${config.host}:${config.port}\n`,
  );
  const stop = () => {
    void app
      .close()
      .then(() => pool.end())
      .then(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
