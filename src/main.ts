import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.ts';
import { config } from './config.ts';
import { jsonLogger, errorFields } from './infrastructure/observability/logger.ts';
import { NestJsonLogger } from './infrastructure/observability/nest-json-logger.ts';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: new NestJsonLogger() });
  // SIGTERM/SIGINT disparam beforeApplicationShutdown (drena os workers) e onApplicationShutdown.
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  jsonLogger.info('application started', { port: config.port });
}

bootstrap().catch((err: unknown) => {
  jsonLogger.error('bootstrap failed', errorFields(err));
  process.exit(1);
});
