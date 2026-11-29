import {
  Inject,
  Injectable,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { GetQueueAttributesCommand, GetQueueUrlCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { registerCollectors } from '../observability/metrics.ts';
import type { UnitOfWork } from '../../application/ports/unit-of-work.ts';
import { ConsumeWagerMessageUseCase } from '../../application/use-cases/consume-wager-message.ts';
import { ProcessWagerTransactionUseCase } from '../../application/use-cases/process-wager-transaction.ts';
import { ResolvePendingTransactionUseCase } from '../../application/use-cases/resolve-pending-transaction.ts';
import { config } from '../../config.ts';
import { jsonLogger } from '../observability/logger.ts';
import { UNIT_OF_WORK } from '../../interfaces/http/tokens.ts';
import { SQS_CLIENT } from './sqs.client.ts';
import { SqsWagerConsumer } from './sqs-wager-consumer.ts';
import { OutboxPublisher } from './outbox-publisher.ts';
import { PendingReferenceWorker } from './pending-reference-worker.ts';

/**
 * Liga os processos de fundo de cada réplica: consumer da fila, publisher da
 * outbox e worker de pendências. Todas as réplicas rodam os três; a
 * coordenação entre elas é do PostgreSQL (inbox, SKIP LOCKED, lock por wallet).
 *
 * No SIGTERM (enableShutdownHooks), `beforeApplicationShutdown` roda ANTES de
 * fechar o banco: o consumer termina a mensagem em andamento e devolve as não
 * iniciadas; publisher e worker terminam o lote corrente.
 */
@Injectable()
export class MessagingRuntime implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private consumer: SqsWagerConsumer | undefined;
  private publisher: OutboxPublisher | undefined;
  private pendingWorker: PendingReferenceWorker | undefined;

  constructor(
    @Inject(UNIT_OF_WORK) private readonly uow: UnitOfWork,
    @Inject(SQS_CLIENT) private readonly sqs: SQSClient,
    @Inject(ProcessWagerTransactionUseCase) private readonly processWager: ProcessWagerTransactionUseCase,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // Lido na hora de subir (não no import), para quem embute a aplicação poder desligar.
    if ((process.env.WORKERS_ENABLED ?? String(config.workers.enabled)) !== 'true') {
      jsonLogger.info('background workers disabled');
      return;
    }
    const url = async (name: string) => (await this.sqs.send(new GetQueueUrlCommand({ QueueName: name }))).QueueUrl!;
    const [queueUrl, deadLetterQueueUrl, eventsQueueUrl] = await Promise.all([
      url(config.queues.wagerTransactions),
      url(config.queues.wagerTransactionsDlq),
      url(config.queues.wagerEvents),
    ]);

    this.consumer = new SqsWagerConsumer(
      this.sqs,
      new ConsumeWagerMessageUseCase(this.uow, this.processWager),
      {
        queueUrl,
        deadLetterQueueUrl,
        pollers: config.workers.consumerPollers,
        maxReceiveCount: Number(process.env.SQS_MAX_RECEIVE_COUNT ?? 5),
        logger: jsonLogger,
      },
    );
    this.publisher = new OutboxPublisher(this.uow, this.sqs, { eventsQueueUrl, logger: jsonLogger });
    this.pendingWorker = new PendingReferenceWorker(this.uow, new ResolvePendingTransactionUseCase(this.uow), {
      logger: jsonLogger,
    });

    // Profundidade da DLQ, lida na hora da coleta de métricas.
    registerCollectors({
      dlqDepth: async () => {
        const attrs = await this.sqs.send(
          new GetQueueAttributesCommand({ QueueUrl: deadLetterQueueUrl, AttributeNames: ['ApproximateNumberOfMessages'] }),
        );
        return Number(attrs.Attributes?.ApproximateNumberOfMessages ?? 0);
      },
    });

    this.consumer.start();
    this.publisher.start();
    this.pendingWorker.start();
    jsonLogger.info('background workers started', { instance: config.instanceId });
  }

  async beforeApplicationShutdown(signal?: string): Promise<void> {
    jsonLogger.info('draining background workers', { signal: signal ?? null });
    await Promise.allSettled([this.consumer?.stop(), this.publisher?.stop(), this.pendingWorker?.stop()]);
    jsonLogger.info('background workers stopped');
  }
}
