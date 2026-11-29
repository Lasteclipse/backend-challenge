import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.ts';
import { config } from './config.ts';
import { jsonLogger, errorFields } from './infrastructure/observability/logger.ts';
import { NestJsonLogger } from './infrastructure/observability/nest-json-logger.ts';
import { applyHttpHardening } from './interfaces/http/http-hardening.ts';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: new NestJsonLogger() });
  applyHttpHardening(app);
  // SIGTERM/SIGINT disparam beforeApplicationShutdown (drena os workers) e onApplicationShutdown.
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  jsonLogger.info('application started', { port: config.port });
}

bootstrap().catch((err: unknown) => {
  jsonLogger.error('bootstrap failed', errorFields(err));
  process.exit(1);
});
