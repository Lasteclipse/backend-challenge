import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.ts';
import { config } from './config.ts';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  // SIGTERM/SIGINT disparam onModuleDestroy/onApplicationShutdown (fechamento gracioso).
  app.enableShutdownHooks();
  await app.listen(config.port, '0.0.0.0');
  console.log(JSON.stringify({ level: 'info', msg: 'application started', instance: config.instanceId, port: config.port }));
}

bootstrap().catch((err: unknown) => {
  console.error(JSON.stringify({ level: 'fatal', msg: 'bootstrap failed', error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
