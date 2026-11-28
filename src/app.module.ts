import { Module, type OnApplicationShutdown } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { ormConfigFromEnv } from './infrastructure/persistence/mikro-orm.config.ts';
import { SQS_CLIENT, createSqsClient } from './infrastructure/messaging/sqs.client.ts';
import { HealthController } from './health/health.controller.ts';

@Module({
  imports: [MikroOrmModule.forRoot(ormConfigFromEnv())],
  controllers: [HealthController],
  providers: [{ provide: SQS_CLIENT, useFactory: createSqsClient }],
})
export class AppModule implements OnApplicationShutdown {
  onApplicationShutdown(signal?: string): void {
    console.log(JSON.stringify({ level: 'info', msg: 'application shutdown complete', signal }));
  }
}
