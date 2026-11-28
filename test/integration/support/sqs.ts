import {
  CreateQueueCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type Message,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { createSqsClient } from '../../../src/infrastructure/messaging/sqs.client.ts';
import { newId } from '../../../src/domain/shared/id.ts';

/** Filas FIFO reais no LocalStack, exclusivas de um teste. */
export interface TestQueues {
  sqs: SQSClient;
  queueUrl: string;
  dlqUrl: string;
  eventsUrl: string;
  destroy(): Promise<void>;
}

export async function createTestQueues(
  name: string,
  options: { maxReceiveCount?: number; visibilityTimeout?: number } = {},
): Promise<TestQueues> {
  const sqs = createSqsClient();
  const suffix = `${name}-${newId().slice(-12)}`;
  const create = async (queueName: string, attributes: Record<string, string> = {}) =>
    (await sqs.send(new CreateQueueCommand({ QueueName: `${queueName}.fifo`, Attributes: { FifoQueue: 'true', ...attributes } })))
      .QueueUrl!;

  const dlqUrl = await create(`t-dlq-${suffix}`);
  const dlqArn = (await sqs.send(new GetQueueAttributesCommand({ QueueUrl: dlqUrl, AttributeNames: ['QueueArn'] })))
    .Attributes!.QueueArn!;
  const queueUrl = await create(`t-main-${suffix}`, {
    VisibilityTimeout: String(options.visibilityTimeout ?? 30),
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: dlqArn, maxReceiveCount: String(options.maxReceiveCount ?? 5) }),
  });
  const eventsUrl = await create(`t-events-${suffix}`);
  return {
    sqs,
    queueUrl,
    dlqUrl,
    eventsUrl,
    async destroy() {
      for (const url of [queueUrl, dlqUrl, eventsUrl]) await sqs.send(new DeleteQueueCommand({ QueueUrl: url })).catch(() => {});
    },
  };
}

export interface WagerMessageData {
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: { amount: string; currency: string };
  referenceExternalTransactionId?: string;
}

export function wagerEnvelope(data: WagerMessageData, messageId = `msg-${newId()}`) {
  return { messageId, type: 'WagerTransactionRequested', occurredAt: new Date().toISOString(), data };
}

/** Envia para a fila FIFO. `dedupeId` diferente força o SQS a entregar duplicatas (simula reenvio). */
export async function send(sqs: SQSClient, queueUrl: string, body: unknown, groupId: string, dedupeId = newId()) {
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: typeof body === 'string' ? body : JSON.stringify(body),
      MessageGroupId: groupId,
      MessageDeduplicationId: dedupeId,
    }),
  );
}

/** Consome (lê e apaga) tudo o que estiver na fila agora. */
export async function receiveAll(sqs: SQSClient, queueUrl: string, _visibility = 30): Promise<Message[]> {
  const all: Message[] = [];
  for (let empty = 0; empty < 2; ) {
    const out = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        VisibilityTimeout: 30,
        MessageAttributeNames: ['All'],
      }),
    );
    const got = out.Messages ?? [];
    if (got.length === 0) {
      empty += 1;
      continue;
    }
    all.push(...got);
    for (const m of got) await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle }));
  }
  return all;
}

export async function approximateCount(sqs: SQSClient, queueUrl: string): Promise<number> {
  const attrs = (
    await sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
      }),
    )
  ).Attributes!;
  return Number(attrs.ApproximateNumberOfMessages ?? 0) + Number(attrs.ApproximateNumberOfMessagesNotVisible ?? 0);
}

/** Espera uma condição ficar verdadeira (polling), com prazo. */
export async function eventually<T>(fn: () => Promise<T>, accept: (v: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T = await fn();
  while (!accept(last)) {
    if (Date.now() > deadline) throw new Error(`condição não atingida em ${timeoutMs} ms; último valor: ${JSON.stringify(last)}`);
    await Bun.sleep(150);
    last = await fn();
  }
  return last;
}
