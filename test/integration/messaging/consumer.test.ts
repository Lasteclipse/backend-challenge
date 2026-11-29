import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { newTraceparent, spansOfTrace, testTracing } from '../support/tracing.ts';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { UnitOfWork, TransactionalRepositories } from '../../../src/application/ports/unit-of-work.ts';
import { TransientInfrastructureError } from '../../../src/application/errors.ts';
import { ConsumeWagerMessageUseCase } from '../../../src/application/use-cases/consume-wager-message.ts';
import { ProcessWagerTransactionUseCase } from '../../../src/application/use-cases/process-wager-transaction.ts';
import { SqsWagerConsumer, type SqsConsumerOptions } from '../../../src/infrastructure/messaging/sqs-wager-consumer.ts';
import { PgUnitOfWork } from '../../../src/infrastructure/persistence/pg-unit-of-work.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { buildApp, command, expectConsistent, newWallet, statusCounts } from '../support/app.ts';
import { approximateCount, createTestQueues, eventually, receiveAll, send, wagerEnvelope, type TestQueues } from '../support/sqs.ts';

/**
 * Consumer contra PostgreSQL e LocalStack reais: inbox, ack após o commit,
 * redelivery, erros transitórios e permanentes, DLQ e shutdown.
 */

let db: TestDatabase;
let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  db = await createTestDatabase('consumer');
  app = buildApp(db.orm);
});
afterAll(async () => {
  await db.destroy();
});

type Outcomes = Record<string, number>;

function consumerFor(q: TestQueues, uow: UnitOfWork, extra: Partial<SqsConsumerOptions> = {}) {
  const outcomes: Outcomes = {};
  const consume = new ConsumeWagerMessageUseCase(uow, new ProcessWagerTransactionUseCase(uow));
  const consumer = new SqsWagerConsumer(q.sqs, consume, {
    queueUrl: q.queueUrl,
    deadLetterQueueUrl: q.dlqUrl,
    pollers: 1,
    waitTimeSeconds: 1,
    transientBackoffBaseSeconds: 1,
    transientBackoffMaxSeconds: 2,
    shutdownGraceMs: 10_000,
    observer: { onOutcome: (o) => (outcomes[o] = (outcomes[o] ?? 0) + 1) },
    ...extra,
  });
  return { consumer, outcomes };
}

/** Mensagem de BET pronta para a fila. */
function betMessage(wallet: { id: string; playerId: string }, amount = '25.00', messageId?: string) {
  const c = command(wallet, 'BET', { amount });
  return { envelope: wagerEnvelope({ ...c, referenceExternalTransactionId: undefined } as never, messageId), command: c };
}

async function countRows(sql: string, params: unknown[]) {
  const [row] = await db.orm.em.fork().execute<Array<{ n: string }>>(sql, params);
  return Number(row?.n ?? 0);
}

describe('Consumer SQS', () => {
  test('processa, grava inbox + outbox na mesma transação e só então dá ack', async () => {
    const q = await createTestQueues('ok');
    const { consumer, outcomes } = consumerFor(q, app.uow);
    try {
      const wallet = await newWallet(app, '100.00');
      const { envelope } = betMessage(wallet);
      await send(q.sqs, q.queueUrl, envelope, wallet.id);
      consumer.start();
      await eventually(() => statusCounts(db.orm, wallet.id), (c) => c.PROCESSED === 1);
      await eventually(() => approximateCount(q.sqs, q.queueUrl), (n) => n === 0);
      expect(await countRows(`select count(*)::text n from inbox_messages where message_id = ?`, [envelope.messageId])).toBe(1);
      // BET processada: WagerTransactionProcessed + WalletBalanceChanged
      expect(
        await countRows(`select count(*)::text n from outbox_messages where payload->>'correlationId' = ?`, [envelope.messageId]),
      ).toBe(2);
      expect(outcomes.processed).toBe(1);
      await expectConsistent(db.orm, wallet.id);
    } finally {
      await consumer.stop();
      await q.destroy();
    }
  });

  test('a mesma mensagem entregue 3 vezes: um único débito, as outras são duplicatas', async () => {
    const q = await createTestQueues('dup');
    const { consumer, outcomes } = consumerFor(q, app.uow);
    try {
      const wallet = await newWallet(app, '100.00');
      const { envelope } = betMessage(wallet, '30.00');
      // dedupeIds diferentes: o SQS entrega as três (simula reentrega at-least-once).
      for (let i = 0; i < 3; i++) await send(q.sqs, q.queueUrl, envelope, wallet.id);
      consumer.start();
      await eventually(async () => outcomes, (o) => (o.processed ?? 0) + (o.duplicate ?? 0) === 3);
      expect(outcomes).toMatchObject({ processed: 1, duplicate: 2 });
      const { wallet: w } = await expectConsistent(db.orm, wallet.id);
      expect(w.balance.toJSON().amount).toBe('70.00');
    } finally {
      await consumer.stop();
      await q.destroy();
    }
  });

  test('worker morto depois do commit e antes do ack: reentrega não duplica', async () => {
    const q = await createTestQueues('crash');
    let crashes = 0;
    const { consumer, outcomes } = consumerFor(q, app.uow, {
      // Primeira vez: simula a queda entre o COMMIT e o DeleteMessage.
      beforeAck: async () => {
        if (crashes++ === 0) throw new Error('simulated crash before ack');
      },
    });
    try {
      const wallet = await newWallet(app, '100.00');
      const { envelope } = betMessage(wallet, '40.00');
      await send(q.sqs, q.queueUrl, envelope, wallet.id);
      consumer.start();
      await eventually(async () => outcomes, (o) => o.duplicate === 1, 20_000);
      await eventually(() => approximateCount(q.sqs, q.queueUrl), (n) => n === 0);
      expect(outcomes.processed).toBe(1);
      const { wallet: w } = await expectConsistent(db.orm, wallet.id);
      expect(w.balance.toJSON().amount).toBe('60.00');
    } finally {
      await consumer.stop();
      await q.destroy();
    }
  });

  test('falha transitória: a mensagem volta e é processada depois', async () => {
    const q = await createTestQueues('transient');
    let failuresLeft = 2;
    const flaky: UnitOfWork = {
      run: (work) => {
        if (failuresLeft-- > 0) return Promise.reject(new TransientInfrastructureError('DATABASE_UNAVAILABLE'));
        return app.uow.run(work);
      },
    };
    const { consumer, outcomes } = consumerFor(q, flaky);
    try {
      const wallet = await newWallet(app, '100.00');
      await send(q.sqs, q.queueUrl, betMessage(wallet).envelope, wallet.id);
      consumer.start();
      await eventually(() => statusCounts(db.orm, wallet.id), (c) => c.PROCESSED === 1, 20_000);
      expect(outcomes.transient).toBe(2);
      expect(await approximateCount(q.sqs, q.dlqUrl)).toBe(0);
    } finally {
      await consumer.stop();
      await q.destroy();
    }
  });

  test('falha transitória que nunca passa: depois de maxReceiveCount o SQS manda para a DLQ', async () => {
    const q = await createTestQueues('exhaust', { maxReceiveCount: 2 });
    const broken: UnitOfWork = { run: () => Promise.reject(new TransientInfrastructureError('DATABASE_UNAVAILABLE')) };
    const { consumer } = consumerFor(q, broken);
    try {
      const wallet = await newWallet(app, '100.00');
      await send(q.sqs, q.queueUrl, betMessage(wallet).envelope, wallet.id);
      consumer.start();
      const dlq = await eventually(() => receiveAll(q.sqs, q.dlqUrl, 1), (m) => m.length === 1, 25_000);
      expect(JSON.parse(dlq[0]!.Body!).type).toBe('WagerTransactionRequested');
      expect(await statusCounts(db.orm, wallet.id)).toEqual({});
    } finally {
      await consumer.stop();
      await q.destroy();
    }
  });

  test('erro permanente vai direto para a DLQ com o motivo; nada é gravado', async () => {
    const q = await createTestQueues('permanent');
    const { consumer, outcomes } = consumerFor(q, app.uow);
    try {
      const wallet = await newWallet(app, '100.00');
      await send(q.sqs, q.queueUrl, '{ not json', 'g1');
      await send(q.sqs, q.queueUrl, wagerEnvelope({ ...command(wallet, 'OPENING') } as never), wallet.id);
      await send(
        q.sqs,
        q.queueUrl,
        wagerEnvelope({ ...command(wallet, 'BET', { walletId: '01900000-0000-7000-8000-000000000000' }) } as never),
        'g3',
      );
      consumer.start();
      await eventually(async () => outcomes, (o) => o['dead-letter'] === 3);
      const dlq = await receiveAll(q.sqs, q.dlqUrl);
      expect(dlq.map((m) => m.MessageAttributes?.failureCode?.StringValue).sort()).toEqual([
        'INVALID_ARGUMENT',
        'INVALID_ARGUMENT',
        'WALLET_NOT_FOUND',
      ]);
      await eventually(() => approximateCount(q.sqs, q.queueUrl), (n) => n === 0);
      expect(await statusCounts(db.orm, wallet.id)).toEqual({});
    } finally {
      await consumer.stop();
      await q.destroy();
    }
  });

  test('última entrega com falha de infraestrutura: grava FAILED (auditável), manda para a DLQ e dá ack', async () => {
    const q = await createTestQueues('failed', { maxReceiveCount: 2 });
    // As duas tentativas de processar falham; o registro do FAILED (3ª execução) funciona.
    let failuresLeft = 2;
    const flaky: UnitOfWork = {
      run: (work) => {
        if (failuresLeft-- > 0) return Promise.reject(new TransientInfrastructureError('LOCK_TIMEOUT'));
        return app.uow.run(work);
      },
    };
    const { consumer } = consumerFor(q, flaky, { maxReceiveCount: 2 });
    try {
      const wallet = await newWallet(app, '100.00');
      const { envelope, command: cmd } = betMessage(wallet, '30.00');
      await send(q.sqs, q.queueUrl, envelope, wallet.id);
      consumer.start();
      await eventually(() => statusCounts(db.orm, wallet.id), (c) => c.FAILED === 1, 25_000);

      const [row] = await db.orm.em
        .fork()
        .execute<Array<{ failure_code: string }>>(`select failure_code from wager_transactions where wallet_id = ? and status = 'FAILED'`, [
          wallet.id,
        ]);
      expect(row!.failure_code).toBe('PERMANENT_INFRASTRUCTURE_ERROR');
      const dlq = await eventually(() => receiveAll(q.sqs, q.dlqUrl), (m) => m.length === 1);
      expect(dlq[0]!.MessageAttributes?.failureCode?.StringValue).toBe('PERMANENT_INFRASTRUCTURE_ERROR');
      await eventually(() => approximateCount(q.sqs, q.queueUrl), (n) => n === 0);

      // Saldo intocado, e o provedor que reenviar recebe a decisão final (não uma nova tentativa).
      const { wallet: w } = await expectConsistent(db.orm, wallet.id);
      expect(w.balance.toJSON().amount).toBe('100.00');
      const replay = await app.processWager.execute(cmd);
      expect(replay).toMatchObject({ status: 'FAILED', failureCode: 'PERMANENT_INFRASTRUCTURE_ERROR', idempotentReplay: true });
    } finally {
      await consumer.stop();
      await q.destroy();
    }
  });

  test('rejeição por regra de negócio: ack, sem DLQ', async () => {
    const q = await createTestQueues('business');
    const { consumer } = consumerFor(q, app.uow);
    try {
      const wallet = await newWallet(app, '10.00');
      await send(q.sqs, q.queueUrl, betMessage(wallet, '50.00').envelope, wallet.id);
      consumer.start();
      await eventually(() => statusCounts(db.orm, wallet.id), (c) => c.REJECTED === 1);
      await eventually(() => approximateCount(q.sqs, q.queueUrl), (n) => n === 0);
      expect(await approximateCount(q.sqs, q.dlqUrl)).toBe(0);
    } finally {
      await consumer.stop();
      await q.destroy();
    }
  });

  test('atomicidade: falha no último passo desfaz transação, saldo, ledger e inbox', async () => {
    const q = await createTestQueues('atomic');
    let failOnce = true;
    // Quebra a gravação da outbox (o último passo) uma vez: a transação inteira volta.
    const faulty: UnitOfWork = {
      run: (work) =>
        app.uow.run((repos: TransactionalRepositories) =>
          work({
            ...repos,
            outbox: {
              ...repos.outbox,
              add: async (m) => {
                if (failOnce) {
                  failOnce = false;
                  throw new TransientInfrastructureError('DATABASE_UNAVAILABLE');
                }
                return repos.outbox.add(m);
              },
            },
          }),
        ),
    };
    const { consumer, outcomes } = consumerFor(q, faulty);
    try {
      const wallet = await newWallet(app, '100.00');
      const { envelope } = betMessage(wallet, '10.00');
      await send(q.sqs, q.queueUrl, envelope, wallet.id);
      consumer.start();
      await eventually(async () => outcomes, (o) => o.transient === 1);
      // Depois da falha e antes da nova entrega: nada daquela tentativa ficou no banco.
      expect(await statusCounts(db.orm, wallet.id)).toEqual({});
      expect(await countRows(`select count(*)::text n from inbox_messages where message_id = ?`, [envelope.messageId])).toBe(0);
      const { wallet: w } = await expectConsistent(db.orm, wallet.id);
      expect(w.balance.toJSON().amount).toBe('100.00');
      // Na reentrega, tudo é gravado junto.
      await eventually(() => statusCounts(db.orm, wallet.id), (c) => c.PROCESSED === 1, 20_000);
      expect(await countRows(`select count(*)::text n from inbox_messages where message_id = ?`, [envelope.messageId])).toBe(1);
    } finally {
      await consumer.stop();
      await q.destroy();
    }
  });

  test('stop(): termina a mensagem em andamento, devolve as não iniciadas e não busca mais', async () => {
    const q = await createTestQueues('shutdown');
    let releaseFirst!: () => void;
    const firstInProgress = new Promise<void>((r) => (releaseFirst = r));
    let firstStarted!: () => void;
    const started = new Promise<void>((r) => (firstStarted = r));
    let calls = 0;
    const slow = consumerFor(q, app.uow, {
      maxMessages: 10,
      beforeAck: async () => {
        if (calls++ === 0) {
          firstStarted();
          await firstInProgress; // mensagem em andamento durante o stop
        }
      },
    });
    try {
      const wallet = await newWallet(app, '100.00');
      for (let i = 0; i < 3; i++) await send(q.sqs, q.queueUrl, betMessage(wallet, '1.00').envelope, wallet.id);
      slow.consumer.start();
      await started;
      const stopping = slow.consumer.stop();
      await Bun.sleep(300);
      releaseFirst();
      await stopping;
      // Só a primeira foi feita por este consumer; ele não pegou mais nada depois do stop.
      expect(slow.outcomes.processed).toBe(1);
      expect((await statusCounts(db.orm, wallet.id)).PROCESSED).toBe(1);

      // Outra instância assume as que foram devolvidas.
      const next = consumerFor(q, app.uow);
      next.consumer.start();
      await eventually(() => statusCounts(db.orm, wallet.id), (c) => c.PROCESSED === 3, 20_000);
      await next.consumer.stop();
      const { wallet: w } = await expectConsistent(db.orm, wallet.id);
      expect(w.balance.toJSON().amount).toBe('97.00');
    } finally {
      await q.destroy();
    }
  });
});

describe('Inbox: messageId reaproveitado (terceira revisão)', () => {
  const consume = () => new ConsumeWagerMessageUseCase(app.uow, new ProcessWagerTransactionUseCase(app.uow));

  test('mesmo messageId com OUTRO conteúdo vai para a DLQ, em vez de sumir como duplicata', async () => {
    const wallet = await newWallet(app, '100.00');
    const first = betMessage(wallet, '10.00', `msg-reused-${wallet.id}`);
    const second = betMessage(wallet, '30.00', first.envelope.messageId);

    const a = await consume().execute(JSON.stringify(first.envelope));
    expect(a).toMatchObject({ action: 'ack', reason: 'processed' });
    const b = await consume().execute(JSON.stringify(second.envelope));
    expect(b).toMatchObject({ action: 'dead-letter', code: 'INBOX_PAYLOAD_CONFLICT' });

    // A segunda operação não foi aplicada nem registrada.
    expect(await statusCounts(db.orm, wallet.id)).toEqual({ PROCESSED: 1 });
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('90.00');
  });

  test('mesmo conteúdo com occurredAt e formatação diferentes continua sendo duplicata', async () => {
    const wallet = await newWallet(app, '100.00');
    const { envelope } = betMessage(wallet, '10.00');
    expect(await consume().execute(JSON.stringify(envelope))).toMatchObject({ reason: 'processed' });

    const resent = { ...envelope, occurredAt: new Date(Date.now() + 60_000).toISOString() };
    const again = await consume().execute(JSON.stringify(resent, null, 2));
    expect(again).toMatchObject({ action: 'ack', reason: 'duplicate' });
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('90.00');
  });

  test('idempotencyKey que não é string é payload inválido (não é convertido)', async () => {
    const wallet = await newWallet(app, '100.00');
    const { envelope } = betMessage(wallet, '10.00');
    const bad = { ...envelope, data: { ...envelope.data, idempotencyKey: 12345 } };
    expect(await consume().execute(JSON.stringify(bad))).toMatchObject({ action: 'dead-letter', code: 'INVALID_ARGUMENT' });
    expect(await statusCounts(db.orm, wallet.id)).toEqual({});
  });
});

describe('Tracing no consumer', () => {
  test('mensagem com traceparent: o consumo continua o trace do produtor, com a transação SQL dentro', async () => {
    const exporter = testTracing();
    const q = await createTestQueues('trace');
    const { consumer } = consumerFor(q, app.uow);
    try {
      const wallet = await newWallet(app, '100.00');
      const { envelope } = betMessage(wallet, '5.00');
      const { traceparent, traceId, parentSpanId } = newTraceparent();
      await q.sqs.send(
        new SendMessageCommand({
          QueueUrl: q.queueUrl,
          MessageBody: JSON.stringify(envelope),
          MessageGroupId: wallet.id,
          MessageDeduplicationId: envelope.messageId,
          MessageAttributes: { traceparent: { DataType: 'String', StringValue: traceparent } },
        }),
      );
      consumer.start();
      const spans = await eventually(async () => spansOfTrace(traceId), (s) => s.some((x) => x.name.startsWith('sqs.consume')));
      const consume = spans.find((s) => s.name.startsWith('sqs.consume'))!;
      expect(consume.parentSpanContext?.spanId).toBe(parentSpanId);
      expect(consume.attributes['messaging.outcome']).toBe('processed');
      expect(consume.attributes['wallet.id']).toBe(wallet.id);
      await eventually(async () => spansOfTrace(traceId).map((s) => s.name), (n) => n.includes('wallet.lock'));
      expect(exporter.getFinishedSpans().length).toBeGreaterThan(0);
    } finally {
      await consumer.stop();
      await q.destroy();
    }
  });
});
