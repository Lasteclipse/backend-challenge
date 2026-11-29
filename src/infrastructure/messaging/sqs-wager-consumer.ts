import { extractContext, ROOT_CONTEXT, SpanKind, trace, withSpan } from '../observability/tracing.ts';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { ConsumeOutcome, ConsumeWagerMessageUseCase } from '../../application/use-cases/consume-wager-message.ts';
import { errorFields, silentLogger, type Logger } from '../observability/logger.ts';
import { metrics } from '../observability/metrics.ts';

export interface SqsConsumerOptions {
  queueUrl: string;
  deadLetterQueueUrl: string;
  /** Loops de long polling por instância. */
  pollers?: number;
  waitTimeSeconds?: number;
  maxMessages?: number;
  /** Backoff da mensagem com erro transitório: base × 2^(entregas−1) segundos, com teto. */
  transientBackoffBaseSeconds?: number;
  transientBackoffMaxSeconds?: number;
  /** Mesmo valor da redrive policy da fila: na última entrega, registra FAILED antes da DLQ. */
  maxReceiveCount?: number;
  /** Tempo máximo esperando mensagens em andamento no shutdown. */
  shutdownGraceMs?: number;
  logger?: Logger;
  /** Ponto de injeção de falha para testes: roda depois do COMMIT e antes do ack. */
  beforeAck?: (message: Message) => Promise<void>;
  observer?: ConsumerObserver;
}

export interface ConsumerObserver {
  onOutcome?(outcome: 'processed' | 'duplicate' | 'conflict' | 'dead-letter' | 'transient', durationMs: number): void;
}

/**
 * Consumer da fila wager-transactions.fifo.
 *
 * - ack (DeleteMessage) SOMENTE depois do COMMIT;
 * - erro de negócio → ack; erro permanente → DLQ + ack; transitório → sem ack,
 *   visibilidade estendida com backoff; depois de maxReceiveCount entregas a
 *   redrive policy da fila manda para a DLQ;
 * - stop(): para de buscar, termina as mensagens em andamento e devolve as que
 *   ainda não começaram (visibilidade 0), para outra instância pegar já.
 */
export class SqsWagerConsumer {
  private running = false;
  private abort = new AbortController();
  private loops: Promise<void>[] = [];
  private inFlight = new Set<Promise<void>>();
  private notStarted = new Set<Message>();
  private readonly log: Logger;

  constructor(
    private readonly sqs: SQSClient,
    private readonly consume: ConsumeWagerMessageUseCase,
    private readonly options: SqsConsumerOptions,
  ) {
    this.log = options.logger ?? silentLogger;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    const pollers = this.options.pollers ?? 2;
    this.loops = Array.from({ length: pollers }, () => this.pollLoop());
    this.log.info('sqs consumer started', { pollers, queue: this.options.queueUrl });
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.abort.abort(); // interrompe o long polling em curso

    // Mensagens recebidas e ainda não iniciadas voltam para a fila imediatamente.
    await Promise.allSettled([...this.notStarted].map((m) => this.releaseNow(m)));

    const grace = this.options.shutdownGraceMs ?? 25_000;
    const drained = Promise.allSettled([...this.inFlight]).then(() => true);
    const timedOut = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), grace));
    const finished = await Promise.race([drained, timedOut]);
    await Promise.allSettled(this.loops);
    this.log.info('sqs consumer stopped', { drained: finished });
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      let messages: Message[] = [];
      try {
        const out = await this.sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: this.options.queueUrl,
            MaxNumberOfMessages: this.options.maxMessages ?? 10,
            WaitTimeSeconds: this.options.waitTimeSeconds ?? 20,
            MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
            // Contexto de trace do produtor, se ele mandou (W3C traceparent).
            MessageAttributeNames: ['traceparent'],
          }),
          { abortSignal: this.abort.signal },
        );
        messages = out.Messages ?? [];
      } catch (err) {
        if (!this.running) break;
        this.log.warn('sqs receive failed', errorFields(err));
        await sleep(1_000);
        continue;
      }

      // Em ordem: numa fila FIFO o lote vem do mesmo grupo (mesma wallet).
      for (const m of messages) this.notStarted.add(m);
      for (const message of messages) {
        if (!this.running) break; // o stop() já devolveu as que sobraram
        this.notStarted.delete(message);
        const work = this.handle(message);
        this.inFlight.add(work);
        try {
          await work;
        } finally {
          this.inFlight.delete(work);
        }
      }
    }
  }

  /** Um span CONSUMER por mensagem, continuando o trace do produtor quando ele manda `traceparent`. */
  private handle(message: Message): Promise<void> {
    const traceparent = message.MessageAttributes?.traceparent?.StringValue;
    return withSpan(
      'sqs.consume wager-transactions',
      {
        kind: SpanKind.CONSUMER,
        parent: traceparent ? extractContext({ traceparent }) : ROOT_CONTEXT,
        attributes: {
          'messaging.system': 'aws_sqs',
          'messaging.operation.type': 'process',
          'messaging.message.id': message.MessageId ?? '',
          'messaging.sqs.receive_count': Number(message.Attributes?.ApproximateReceiveCount ?? '1'),
        },
      },
      () => this.handleWithin(message),
    );
  }

  private async handleWithin(message: Message): Promise<void> {
    const started = performance.now();
    const sqsMessageId = message.MessageId;
    const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? '1');
    try {
      const outcome = await this.consume.execute(message.Body ?? '');
      const fields = {
        sqsMessageId,
        receiveCount,
        outcome: outcome.action === 'dead-letter' ? 'dead-letter' : outcome.reason,
        messageId: outcome.meta.messageId,
        correlationId: outcome.meta.messageId,
        walletId: outcome.meta.walletId,
        providerId: outcome.meta.providerId,
      };
      recordOutcomeMetrics(outcome, performance.now() - started);
      trace.getActiveSpan()?.setAttributes({
        'messaging.outcome': fields.outcome,
        ...(fields.walletId ? { 'wallet.id': fields.walletId } : {}),
        ...(fields.providerId ? { 'provider.id': fields.providerId } : {}),
      });

      if (outcome.action === 'dead-letter') {
        await this.sendToDeadLetter(message, outcome.code, outcome.reason);
        this.log.warn('message sent to dead-letter queue', { ...fields, code: outcome.code, reason: outcome.reason.slice(0, 200) });
        this.options.observer?.onOutcome?.('dead-letter', performance.now() - started);
      } else {
        if (outcome.reason === 'processed') {
          this.log.info('message processed', {
            ...fields,
            transactionId: outcome.result.transactionId,
            status: outcome.result.status,
            idempotentReplay: outcome.result.idempotentReplay,
          });
        } else {
          this.log.info('message acknowledged without processing', fields);
        }
        this.options.observer?.onOutcome?.(outcome.reason, performance.now() - started);
      }

      await this.options.beforeAck?.(message);
      await this.ack(message);
    } catch (err) {
      // Última entrega permitida: tenta deixar registro auditável (FAILED) antes da DLQ.
      if (receiveCount >= (this.options.maxReceiveCount ?? 5) && (await this.failPermanently(message, err))) return;

      // Transitório: não apaga. Estende a visibilidade com backoff; a fila reentrega depois.
      const base = this.options.transientBackoffBaseSeconds ?? 2;
      const max = this.options.transientBackoffMaxSeconds ?? 300;
      const delay = Math.min(base * 2 ** (receiveCount - 1), max);
      this.log.warn('message processing failed, will retry', { sqsMessageId, receiveCount, retryInSeconds: delay, ...errorFields(err) });
      metrics.sqsMessages.inc({ outcome: 'transient' });
      metrics.sqsRetries.inc();
      this.options.observer?.onOutcome?.('transient', performance.now() - started);
      await this.changeVisibility(message, delay);
    }
  }

  /**
   * Grava a operação como FAILED, copia a mensagem para a DLQ com o motivo e
   * dá ack. Se nem isso der (banco ainda fora), devolve false: a mensagem
   * segue o caminho normal e a redrive policy a leva para a DLQ.
   */
  private async failPermanently(message: Message, cause: unknown): Promise<boolean> {
    try {
      const result = await this.consume.recordPermanentFailure(message.Body ?? '');
      if (!result) return false;
      await this.sendToDeadLetter(message, 'PERMANENT_INFRASTRUCTURE_ERROR', cause instanceof Error ? cause.message : String(cause));
      await this.ack(message);
      metrics.sqsMessages.inc({ outcome: 'failed' });
      metrics.transactions.inc({ status: result.status, channel: 'sqs' });
      this.log.error('message failed permanently after exhausting deliveries', {
        sqsMessageId: message.MessageId,
        transactionId: result.transactionId,
        status: result.status,
        ...errorFields(cause),
      });
      return true;
    } catch (err) {
      this.log.warn('could not record permanent failure', { sqsMessageId: message.MessageId, ...errorFields(err) });
      return false;
    }
  }

  private async sendToDeadLetter(message: Message, code: string, reason: string): Promise<void> {
    await this.sqs.send(
      new SendMessageCommand({
        QueueUrl: this.options.deadLetterQueueUrl,
        MessageBody: message.Body ?? '',
        MessageGroupId: message.Attributes?.MessageGroupId ?? 'dead-letter',
        MessageDeduplicationId: message.MessageId ?? `${Date.now()}`,
        MessageAttributes: {
          failureCode: { DataType: 'String', StringValue: code },
          failureReason: { DataType: 'String', StringValue: reason.slice(0, 256) },
        },
      }),
    );
  }

  private async ack(message: Message): Promise<void> {
    await this.sqs.send(new DeleteMessageCommand({ QueueUrl: this.options.queueUrl, ReceiptHandle: message.ReceiptHandle }));
  }

  private releaseNow(message: Message): Promise<void> {
    return this.changeVisibility(message, 0);
  }

  private async changeVisibility(message: Message, seconds: number): Promise<void> {
    try {
      await this.sqs.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: this.options.queueUrl,
          ReceiptHandle: message.ReceiptHandle,
          VisibilityTimeout: Math.max(0, Math.trunc(seconds)),
        }),
      );
    } catch (err) {
      // Sem a mudança, a mensagem volta sozinha quando o visibility timeout da fila vencer.
      this.log.warn('change visibility failed', { sqsMessageId: message.MessageId, ...errorFields(err) });
    }
  }
}

function recordOutcomeMetrics(outcome: ConsumeOutcome, durationMs: number): void {
  // No dead-letter, `reason` é texto livre: o label usa só o tipo de resultado.
  metrics.sqsMessages.inc({ outcome: outcome.action === 'dead-letter' ? 'dead-letter' : outcome.reason });
  if (outcome.action === 'dead-letter') {
    metrics.sqsDeadLettered.inc({ code: outcome.code });
    return;
  }
  if (outcome.reason === 'duplicate') metrics.inboxDuplicates.inc();
  if (outcome.reason === 'conflict') metrics.idempotencyConflicts.inc({ channel: 'sqs' });
  if (outcome.reason === 'processed') {
    if (outcome.result.idempotentReplay) metrics.idempotentReplays.inc({ channel: 'sqs' });
    else metrics.transactions.inc({ status: outcome.result.status, channel: 'sqs' });
    metrics.processing.observe(durationMs / 1000, { channel: 'sqs' });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
