import { SendMessageBatchCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { OutboxMessage } from '../../domain/messaging/outbox-message.ts';

/** Máximo de entradas por SendMessageBatch no SQS. */
const SQS_BATCH_LIMIT = 10;
import type { UnitOfWork } from '../../application/ports/unit-of-work.ts';
import { systemClock, type Clock } from '../../application/ports/unit-of-work.ts';
import { silentLogger, type Logger } from '../observability/logger.ts';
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
      const due = await outbox.claimDue(now, this.options.batchSize ?? 100);
      const publishedNow: OutboxMessage[] = [];
      let failed = 0;

      const fail = async (message: OutboxMessage, error: string) => {
        message.scheduleRetry(this.clock());
        await outbox.saveRetry(message, error);
        failed += 1;
        this.log.warn('outbox publish failed', {
          eventId: message.id,
          eventType: message.eventType,
          attempts: message.attempts,
          errorMessage: error,
        });
      };

      // SendMessageBatch: até 10 mensagens por chamada ao SQS. Os lotes vão em
      // sequência, na ordem de occurred_at, para preservar a ordem por agregado
      // dentro deste publisher.
      for (let i = 0; i < due.length; i += SQS_BATCH_LIMIT) {
        const chunk = due.slice(i, i + SQS_BATCH_LIMIT);
        let failedIds = new Map<string, string>();
        try {
          const out = await this.sqs.send(
            new SendMessageBatchCommand({
              QueueUrl: this.options.eventsQueueUrl,
              Entries: chunk.map((m) => ({
                Id: m.id,
                MessageBody: JSON.stringify(m.payload),
                MessageGroupId: m.aggregateId,
                MessageDeduplicationId: m.id,
                MessageAttributes: { eventType: { DataType: 'String', StringValue: m.eventType } },
              })),
            }),
          );
          // Falha parcial: o SQS devolve quais entradas não entraram.
          failedIds = new Map((out.Failed ?? []).map((f) => [f.Id!, `${f.Code}: ${f.Message ?? ''}`]));
        } catch (err) {
          failedIds = new Map(chunk.map((m) => [m.id, err instanceof Error ? err.message : String(err)]));
        }
        for (const message of chunk) {
          const error = failedIds.get(message.id);
          if (error !== undefined) {
            await fail(message, error);
            continue;
          }
          await this.options.afterSend?.(message.id);
          message.markPublished(this.clock());
          publishedNow.push(message);
        }
      }
      // Um UPDATE para o lote inteiro, em vez de um por evento.
      if (publishedNow.length) await outbox.markManyPublished(publishedNow, this.clock());
      const published = publishedNow.length;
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
