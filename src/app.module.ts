import { Inject, Injectable, Module, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfigFromEnv } from './infrastructure/persistence/mikro-orm.config.ts';
import { PgUnitOfWork } from './infrastructure/persistence/pg-unit-of-work.ts';
import { SQS_CLIENT, createSqsClient } from './infrastructure/messaging/sqs.client.ts';
import { MessagingRuntime } from './infrastructure/messaging/messaging-runtime.ts';
import { jsonLogger } from './infrastructure/observability/logger.ts';
import { metrics, registerCollectors } from './infrastructure/observability/metrics.ts';
import { HealthController } from './health/health.controller.ts';
import type { UnitOfWork } from './application/ports/unit-of-work.ts';
import { CreateWalletUseCase } from './application/use-cases/create-wallet.ts';
import { ProcessWagerTransactionUseCase } from './application/use-cases/process-wager-transaction.ts';
import { WalletQueries } from './application/use-cases/queries.ts';
import { ReconcileWalletUseCase, type ReconciliationReport } from './application/use-cases/reconcile-wallet.ts';
import { WalletsController } from './interfaces/http/wallets.controller.ts';
import { WageringController } from './interfaces/http/wagering.controller.ts';
import { MetricsController } from './interfaces/http/metrics.controller.ts';
import { HttpErrorFilter } from './interfaces/http/http-error.filter.ts';
import { ObservabilityInterceptor } from './interfaces/http/observability.interceptor.ts';
import { ProviderAuthGuard } from './interfaces/http/provider-auth.guard.ts';
import { UNIT_OF_WORK } from './interfaces/http/tokens.ts';

/** Divergência de reconciliação: log estruturado + métrica. Nunca corrige. */
const reconciliationObserver = {
  onDivergence(report: ReconciliationReport): void {
    metrics.reconciliationDivergences.inc();
    jsonLogger.warn('reconciliation divergence', {
      walletId: report.walletId,
      checkedEntries: report.checkedEntries,
      consistent: false,
    });
  },
};

/** Liga os gauges da outbox (pendentes e lag) à leitura do banco na hora da coleta. */
@Injectable()
class OutboxMetricsCollector implements OnModuleInit {
  constructor(@Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork) {}

  onModuleInit(): void {
    const stats = () => this.uow.run(({ outbox }) => outbox.pendingStats(new Date()));
    registerCollectors({
      outboxPending: async () => (await stats()).pending,
      outboxLagSeconds: async () => (await stats()).oldestAgeMs / 1000,
    });
  }
}

@Module({
  imports: [MikroOrmModule.forRoot(ormConfigFromEnv())],
  controllers: [HealthController, MetricsController, WalletsController, WageringController],
  providers: [
    { provide: SQS_CLIENT, useFactory: createSqsClient },
    { provide: APP_FILTER, useClass: HttpErrorFilter },
    { provide: APP_INTERCEPTOR, useClass: ObservabilityInterceptor },
    ProviderAuthGuard,
    { provide: UNIT_OF_WORK, useFactory: (orm: MikroORM) => new PgUnitOfWork(orm), inject: [MikroORM] },
    {
      provide: CreateWalletUseCase,
      useFactory: (uow: UnitOfWork) => new CreateWalletUseCase(uow),
      inject: [UNIT_OF_WORK],
    },
    {
      provide: ProcessWagerTransactionUseCase,
      useFactory: (uow: UnitOfWork) => new ProcessWagerTransactionUseCase(uow),
      inject: [UNIT_OF_WORK],
    },
    { provide: WalletQueries, useFactory: (uow: UnitOfWork) => new WalletQueries(uow), inject: [UNIT_OF_WORK] },
    {
      provide: ReconcileWalletUseCase,
      useFactory: (uow: UnitOfWork) => new ReconcileWalletUseCase(uow, reconciliationObserver),
      inject: [UNIT_OF_WORK],
    },
    OutboxMetricsCollector,
    MessagingRuntime,
  ],
})
export class AppModule implements OnApplicationShutdown {
  onApplicationShutdown(signal?: string): void {
    jsonLogger.info('application shutdown complete', { signal: signal ?? null });
  }
}
