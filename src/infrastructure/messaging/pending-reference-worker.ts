import { ROOT_CONTEXT, untraced, withSpan } from '../observability/tracing.ts';
import type { UnitOfWork } from '../../application/ports/unit-of-work.ts';
import { systemClock, type Clock } from '../../application/ports/unit-of-work.ts';
import type { ResolvePendingTransactionUseCase } from '../../application/use-cases/resolve-pending-transaction.ts';
import { errorFields, silentLogger, type Logger } from '../observability/logger.ts';
import { PollingLoop } from './polling-loop.ts';
import { metrics } from '../observability/metrics.ts';

export interface PendingReferenceWorkerOptions {
  batchSize?: number;
  idleMs?: number;
  /** Quanto tempo uma pendência fica reservada para este worker antes de outra instância poder pegá-la. */
  leaseMs?: number;
  logger?: Logger;
}

/**
 * Worker agendado das transações em PENDING_REFERENCE. Reserva as pendências
 * vencidas (SKIP LOCKED + lease) e chama o caso de uso, que aplica o backoff
 * ou desiste no limite de tentativas.
 */
export class PendingReferenceWorker {
  private readonly loop: PollingLoop;
  private readonly log: Logger;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly resolvePending: ResolvePendingTransactionUseCase,
    private readonly options: PendingReferenceWorkerOptions = {},
    private readonly clock: Clock = systemClock,
  ) {
    this.log = options.logger ?? silentLogger;
    this.loop = new PollingLoop('pending reference worker', () => this.runOnce(), options.idleMs ?? 1_000, this.log);
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  async runOnce(): Promise<number> {
    const now = this.clock();
    // O poll (quase sempre vazio) não gera span; cada retentativa gera.
    const claimed = await untraced(() =>
      this.uow.run(({ transactions }) =>
        transactions.claimDueReferenceRetries(
          now,
          new Date(now.getTime() + (this.options.leaseMs ?? 30_000)),
          this.options.batchSize ?? 20,
        ),
      ),
    );
    for (const { id, attempts } of claimed) {
      try {
        const result = await withSpan(
          'reference.retry',
          { parent: ROOT_CONTEXT, attributes: { 'transaction.id': id, 'retry.attempt': attempts + 1 } },
          async (span) => {
            const r = await this.resolvePending.execute(id, { attemptsSoFar: attempts });
            span.setAttribute('transaction.status', r.status);
            return r;
          },
        );
        metrics.referenceRetries.inc({ result: result.status });
        if (!result.idempotentReplay && result.status !== 'PENDING_REFERENCE') {
          metrics.transactions.inc({ status: result.status, channel: 'worker' });
        }
        this.log.info('pending reference retried', {
          transactionId: id,
          attempt: attempts + 1,
          status: result.status,
          failureCode: result.failureCode,
        });
      } catch (err) {
        // A reserva vence sozinha: outra rodada (desta ou de outra instância) tenta de novo.
        this.log.warn('pending reference retry failed', { transactionId: id, ...errorFields(err) });
      }
    }
    return claimed.length;
  }
}
