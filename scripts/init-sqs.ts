/**
 * Cria (idempotente) a fila FIFO principal e a DLQ, com redrive policy.
 * Roda como container one-shot antes das réplicas da aplicação; funciona
 * igual em LocalStack, MiniStack ou AWS real.
 */
import { CreateQueueCommand, GetQueueAttributesCommand } from '@aws-sdk/client-sqs';
import { createSqsClient } from '../src/infrastructure/messaging/sqs.client.ts';
import { config } from '../src/config.ts';

const MAX_RECEIVE_COUNT = process.env.SQS_MAX_RECEIVE_COUNT ?? '5';
const VISIBILITY_TIMEOUT_SECONDS = process.env.SQS_VISIBILITY_TIMEOUT ?? '30';

const sqs = createSqsClient();

async function retry<T>(fn: () => Promise<T>, attempts = 30, delayMs = 1_000): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

const dlq = await retry(() =>
  sqs.send(
    new CreateQueueCommand({
      QueueName: config.queues.wagerTransactionsDlq,
      Attributes: { FifoQueue: 'true', MessageRetentionPeriod: '1209600' },
    }),
  ),
);

const dlqAttrs = await sqs.send(
  new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ['QueueArn'] }),
);
const dlqArn = dlqAttrs.Attributes?.QueueArn;
if (!dlqArn) throw new Error('DLQ ARN not returned');

const main = await sqs.send(
  new CreateQueueCommand({
    QueueName: config.queues.wagerTransactions,
    Attributes: {
      FifoQueue: 'true',
      // Dedup do broker é só otimização — a garantia real é a inbox no PostgreSQL.
      ContentBasedDeduplication: 'false',
      VisibilityTimeout: VISIBILITY_TIMEOUT_SECONDS,
      RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: MAX_RECEIVE_COUNT }),
    },
  }),
);

// Destino dos eventos de integração (outbox). FIFO por aggregateId; o
// MessageDeduplicationId é o eventId, e o consumidor final deduplica por ele.
const events = await sqs.send(
  new CreateQueueCommand({
    QueueName: config.queues.wagerEvents,
    Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false' },
  }),
);

console.log(
  JSON.stringify({
    level: 'info',
    msg: 'sqs queues ready',
    queue: main.QueueUrl,
    dlq: dlq.QueueUrl,
    events: events.QueueUrl,
    maxReceiveCount: MAX_RECEIVE_COUNT,
  }),
);
