import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { UnitOfWork } from '../../application/ports/unit-of-work.ts';
import { systemClock, type Clock } from '../../application/ports/unit-of-work.ts';
import { errorFields, silentLogger, type Logger } from '../observability/logger.ts';
import { PollingLoop } from './polling-loop.ts';
import { metrics } from '../observability/metrics.ts';

export interface OutboxPublisherOptions {
  eventsQueueUrl: string;
  batchSize?: number;
  idleMs?: number;
  logger?: Logger;
  /** Ponto de injeção de falha para testes: roda depois do SendMessage e antes de marcar publicado. */
  afterSend?: (eventId: string) => Promise<void>;
  observer?: { onPublished?(count: number): void; onFailed?(count: number): void };
}

/**
 * Publica os eventos pendentes da outbox.
 *
 * Cada lote roda numa transação que trava as linhas com FOR UPDATE SKIP LOCKED:
 * vários publishers (um por réplica) trabalham ao mesmo tempo em linhas
 * diferentes, sem esperar um pelo outro.
 *
 * Entrega pelo menos uma vez: se o processo morrer depois do SendMessage e
 * antes do COMMIT que marca `published_at`, a linha volta a ficar pendente e é
 * publicada de novo — com o MESMO eventId (e o mesmo MessageDeduplicationId),
 * então o consumidor descarta a repetição.
 */
export class OutboxPublisher {
  private readonly loop: PollingLoop;
  private readonly log: Logger;

  constructor(
    private readonly uow: UnitOfWork,
    private readonly sqs: SQSClient,
    private readonly options: OutboxPublisherOptions,
    private readonly clock: Clock = systemClock,
  ) {
    this.log = options.logger ?? silentLogger;
    this.loop = new PollingLoop('outbox publisher', () => this.publishBatch(), options.idleMs ?? 500, this.log);
  }

  start(): void {
    this.loop.start();
  }

  stop(): Promise<void> {
    return this.loop.stop();
  }

  /** Publica um lote; devolve quantas mensagens foram tratadas (publicadas ou reagendadas). */
  async publishBatch(): Promise<number> {
    return this.uow.run(async ({ outbox }) => {
      const now = this.clock();
      const due = await outbox.claimDue(now, this.options.batchSize ?? 20);
      let published = 0;
      let failed = 0;
      for (const message of due) {
        try {
          await this.sqs.send(
            new SendMessageCommand({
              QueueUrl: this.options.eventsQueueUrl,
              MessageBody: JSON.stringify(message.payload),
              MessageGroupId: message.aggregateId,
              MessageDeduplicationId: message.id,
              MessageAttributes: { eventType: { DataType: 'String', StringValue: message.eventType } },
            }),
          );
          await this.options.afterSend?.(message.id);
          message.markPublished(this.clock());
          await outbox.markPublished(message);
          published += 1;
        } catch (err) {
          message.scheduleRetry(this.clock());
          await outbox.saveRetry(message, err instanceof Error ? err.message : String(err));
          failed += 1;
          this.log.warn('outbox publish failed', {
            eventId: message.id,
            eventType: message.eventType,
            attempts: message.attempts,
            ...errorFields(err),
          });
        }
      }
      if (published) {
        metrics.outboxPublished.inc({}, published);
        this.options.observer?.onPublished?.(published);
      }
      if (failed) {
        metrics.outboxFailures.inc({}, failed);
        this.options.observer?.onFailed?.(failed);
      }
      return due.length;
    });
  }
}
