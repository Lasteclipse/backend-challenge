import { Module, type OnApplicationShutdown } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfigFromEnv } from './infrastructure/persistence/mikro-orm.config.ts';
import { PgUnitOfWork } from './infrastructure/persistence/pg-unit-of-work.ts';
import { SQS_CLIENT, createSqsClient } from './infrastructure/messaging/sqs.client.ts';
import { HealthController } from './health/health.controller.ts';
import type { UnitOfWork } from './application/ports/unit-of-work.ts';
import { CreateWalletUseCase } from './application/use-cases/create-wallet.ts';
import { ProcessWagerTransactionUseCase } from './application/use-cases/process-wager-transaction.ts';
import { WalletQueries } from './application/use-cases/queries.ts';
import { ReconcileWalletUseCase, type ReconciliationReport } from './application/use-cases/reconcile-wallet.ts';
import { WalletsController } from './interfaces/http/wallets.controller.ts';
import { WageringController } from './interfaces/http/wagering.controller.ts';
import { HttpErrorFilter } from './interfaces/http/http-error.filter.ts';
import { ProviderAuthGuard } from './interfaces/http/provider-auth.guard.ts';
import { UNIT_OF_WORK } from './interfaces/http/tokens.ts';
import { MessagingRuntime } from './infrastructure/messaging/messaging-runtime.ts';

/** Divergência de reconciliação: log estruturado (a métrica entra na etapa de observabilidade). */
const reconciliationObserver = {
  onDivergence(report: ReconciliationReport): void {
    console.warn(
      JSON.stringify({
        level: 'warn',
        msg: 'reconciliation divergence',
        walletId: report.walletId,
        difference: report.difference.amount,
        checkedEntries: report.checkedEntries,
      }),
    );
  },
};

@Module({
  imports: [MikroOrmModule.forRoot(ormConfigFromEnv())],
  controllers: [HealthController, WalletsController, WageringController],
  providers: [
    { provide: SQS_CLIENT, useFactory: createSqsClient },
    { provide: APP_FILTER, useClass: HttpErrorFilter },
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
    MessagingRuntime,
  ],
})
export class AppModule implements OnApplicationShutdown {
  onApplicationShutdown(signal?: string): void {
    console.log(JSON.stringify({ level: 'info', msg: 'application shutdown complete', signal }));
  }
}
