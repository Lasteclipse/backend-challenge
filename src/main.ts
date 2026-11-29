import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.ts';
import { config } from './config.ts';
import { jsonLogger, errorFields } from './infrastructure/observability/logger.ts';
import { NestJsonLogger } from './infrastructure/observability/nest-json-logger.ts';
import { applyHttpHardening } from './interfaces/http/http-hardening.ts';
import { applyHttpTracing } from './interfaces/http/http-tracing.ts';
import { initTracing } from './infrastructure/observability/tracing.ts';

async function bootstrap(): Promise<void> {
  // Antes de tudo: o que roda depois já nasce com o tracer configurado (no-op sem OTEL_EXPORTER_OTLP_ENDPOINT).
  const tracing = initTracing();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: new NestJsonLogger() });
  applyHttpTracing(app);
  applyHttpHardening(app);
  // SIGTERM/SIGINT disparam beforeApplicationShutdown (drena os workers) e onApplicationShutdown.
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  jsonLogger.info('application started', { port: config.port, tracing });
}

bootstrap().catch((err: unknown) => {
  jsonLogger.error('bootstrap failed', errorFields(err));
  process.exit(1);
});
