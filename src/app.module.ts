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
import { flushTracing } from './infrastructure/observability/tracing.ts';
import { HealthController } from './health/health.controller.ts';
import type { UnitOfWork } from './application/ports/unit-of-work.ts';
import { CreateWalletUseCase } from './application/use-cases/create-wallet.ts';
import { ProcessWagerTransactionUseCase } from './application/use-cases/process-wager-transaction.ts';
import { WalletQueries } from './application/use-cases/queries.ts';
import { ReconcileWalletUseCase, type ReconciliationReport } from './application/use-cases/reconcile-wallet.ts';
import { WalletsController } from './interfaces/http/wallets.controller.ts';
import { LedgerController } from './interfaces/http/ledger.controller.ts';
import { TrialBalanceQuery, type TrialBalanceView } from './application/use-cases/trial-balance.ts';
import { WageringController } from './interfaces/http/wagering.controller.ts';
import { MetricsController } from './interfaces/http/metrics.controller.ts';
import { HttpErrorFilter } from './interfaces/http/http-error.filter.ts';
import { ObservabilityInterceptor } from './interfaces/http/observability.interceptor.ts';
import { DisabledAuthentication, ProviderAuthGuard } from './interfaces/http/provider-auth.guard.ts';
import { CALLER_IDENTITY_PORT, type CallerIdentityPort } from './interfaces/http/auth/identity.ts';
import { JwtIdentityVerifier } from './infrastructure/auth/jwt-identity-verifier.ts';
import { UNIT_OF_WORK } from './interfaces/http/tokens.ts';

/**
 * Autenticação, decidida quando a aplicação sobe (e não no import do módulo):
 * - AUTH_MODE=oidc (padrão): JWT do Keycloak, validado pelas chaves públicas do realm;
 * - AUTH_MODE=disabled: sem autenticação; só para desenvolvimento e testes, e avisa no log.
 * Seguro por padrão: sem AUTH_MODE, é oidc, e falta de configuração impede a subida.
 */
function identityPortFromEnv(): CallerIdentityPort {
  const mode = process.env.AUTH_MODE ?? 'oidc';
  if (mode === 'disabled') {
    jsonLogger.warn('authentication disabled (AUTH_MODE=disabled): do not use outside development');
    return new DisabledAuthentication();
  }
  if (mode !== 'oidc') throw new Error(`AUTH_MODE must be "oidc" or "disabled", got "${mode}"`);
  const need = (name: string) => {
    const v = process.env[name];
    if (!v) throw new Error(`Missing required environment variable for AUTH_MODE=oidc: ${name}`);
    return v;
  };
  return new JwtIdentityVerifier({
    issuer: need('OIDC_ISSUER'),
    jwksUrl: need('OIDC_JWKS_URL'),
    audience: process.env.OIDC_AUDIENCE ?? 'wagering-api',
  });
}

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

/** Balancete que não fecha: log estruturado + métrica (mesmo contador da reconciliação). Nunca corrige. */
const trialBalanceObserver = {
  onTrialBalanceDivergence(view: TrialBalanceView): void {
    metrics.reconciliationDivergences.inc();
    jsonLogger.warn('trial balance divergence', { currency: view.currency, consistent: false });
  },
};

/** No shutdown, envia os spans que ainda estão no buffer. */
@Injectable()
class TracingShutdown implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    await flushTracing();
  }
}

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
  controllers: [HealthController, MetricsController, WalletsController, WageringController, LedgerController],
  providers: [
    { provide: SQS_CLIENT, useFactory: createSqsClient },
    { provide: APP_FILTER, useClass: HttpErrorFilter },
    { provide: APP_INTERCEPTOR, useClass: ObservabilityInterceptor },
    { provide: CALLER_IDENTITY_PORT, useFactory: identityPortFromEnv },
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
    {
      provide: TrialBalanceQuery,
      useFactory: (uow: UnitOfWork) => new TrialBalanceQuery(uow, trialBalanceObserver),
      inject: [UNIT_OF_WORK],
    },
    OutboxMetricsCollector,
    TracingShutdown,
    MessagingRuntime,
  ],
})
export class AppModule implements OnApplicationShutdown {
  onApplicationShutdown(signal?: string): void {
    jsonLogger.info('application shutdown complete', { signal: signal ?? null });
  }
}
