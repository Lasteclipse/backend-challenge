import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { UnitOfWork } from '../../../src/application/ports/unit-of-work.ts';
import { OutboxPublisher } from '../../../src/infrastructure/messaging/outbox-publisher.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { buildApp, command, newWallet } from '../support/app.ts';
import { createTestQueues, receiveAll, type TestQueues } from '../support/sqs.ts';

/** Transactional outbox contra PostgreSQL e LocalStack reais. */

let db: TestDatabase;
let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  db = await createTestDatabase('outbox');
  app = buildApp(db.orm);
});
afterAll(async () => {
  await db.destroy();
});

/** Cliente SQS que conta os SendMessage por eventId (o FIFO esconderia duplicatas na fila). */
function countingClient(real: SQSClient, opts: { failFirst?: number } = {}) {
  const sends = new Map<string, number>();
  let failuresLeft = opts.failFirst ?? 0;
  const client = {
    send: (cmd: unknown, o?: unknown) => {
      if (cmd instanceof SendMessageCommand) {
        const id = cmd.input.MessageDeduplicationId!;
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          return Promise.reject(new Error('sqs unavailable'));
        }
        sends.set(id, (sends.get(id) ?? 0) + 1);
      }
      return (real.send as (c: unknown, o?: unknown) => Promise<unknown>)(cmd, o);
    },
  } as unknown as SQSClient;
  return { client, sends };
}

async function pendingCount() {
  const [row] = await db.orm.em
    .fork()
    .execute<Array<{ n: string }>>(`select count(*)::text n from outbox_messages where published_at is null`);
  return Number(row!.n);
}

/** Publica tudo o que estiver pendente (vários lotes). */
async function drain(publisher: OutboxPublisher) {
  while ((await publisher.publishBatch()) > 0) {
    /* continua */
  }
}

describe('Transactional outbox', () => {
  let q: TestQueues;
  beforeAll(async () => {
    q = await createTestQueues('outbox');
  });
  afterAll(async () => {
    await q.destroy();
  });

  test('BET gera Processed + BalanceChanged com envelope versionado; o publisher entrega e marca', async () => {
    await drain(new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl })); // limpa o que já existia
    await receiveAll(q.sqs, q.eventsUrl, 1);

    const wallet = await newWallet(app, '100.00');
    const result = await app.processWager.execute(command(wallet, 'BET', { amount: '25.00' }), { correlationId: 'corr-1' });
    const rows = await db.orm.em
      .fork()
      .execute<Array<{ event_type: string; payload: Record<string, unknown> }>>(
        `select event_type, payload from outbox_messages where payload->>'correlationId' = 'corr-1' order by event_type`,
      );
    expect(rows.map((r) => r.event_type)).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
    const changed = rows[1]!.payload as { data: Record<string, unknown>; version: number; eventType: string };
    expect(changed.version).toBe(1);
    expect(changed.data).toMatchObject({
      walletId: wallet.id,
      transactionId: result.transactionId,
      direction: 'DEBIT',
      money: { amount: '25.00', currency: 'BRL' },
      balanceBefore: { amount: '100.00', currency: 'BRL' },
      balanceAfter: { amount: '75.00', currency: 'BRL' },
      walletVersion: 2,
    });

    await drain(new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl }));
    expect(await pendingCount()).toBe(0);
    const events = (await receiveAll(q.sqs, q.eventsUrl, 1)).map((m) => JSON.parse(m.Body!));
    const mine = events.filter((e) => e.correlationId === 'corr-1');
    expect(mine.map((e) => e.eventType).sort()).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
  });

  test('LOSS gera só Processed; rejeição gera só Rejected (saldo não mudou)', async () => {
    const wallet = await newWallet(app, '5.00');
    await app.processWager.execute(command(wallet, 'LOSS', { amount: '0.00' }), { correlationId: 'corr-loss' });
    await app.processWager.execute(command(wallet, 'BET', { amount: '50.00' }), { correlationId: 'corr-rej' });
    const types = async (corr: string) =>
      (
        await db.orm.em
          .fork()
          .execute<Array<{ event_type: string }>>(`select event_type from outbox_messages where payload->>'correlationId' = ?`, [corr])
      ).map((r) => r.event_type);
    expect(await types('corr-loss')).toEqual(['WagerTransactionProcessed']);
    expect(await types('corr-rej')).toEqual(['WagerTransactionRejected']);
  });

  test('dois publishers ao mesmo tempo sobre a mesma outbox: cada evento enviado uma única vez', async () => {
    const wallet = await newWallet(app, '1000.00');
    await drain(new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl }));
    await Promise.all(Array.from({ length: 30 }, () => app.processWager.execute(command(wallet, 'BET', { amount: '1.00' }))));
    expect(await pendingCount()).toBe(60); // 30 × (Processed + BalanceChanged)

    const a = countingClient(q.sqs);
    const b = countingClient(q.sqs);
    const pa = new OutboxPublisher(app.uow, a.client, { eventsQueueUrl: q.eventsUrl, batchSize: 5 });
    const pb = new OutboxPublisher(app.uow, b.client, { eventsQueueUrl: q.eventsUrl, batchSize: 5 });
    await Promise.all([drain(pa), drain(pb)]);

    expect(await pendingCount()).toBe(0);
    const all = [...a.sends.keys(), ...b.sends.keys()];
    expect(all).toHaveLength(60);
    expect(new Set(all).size).toBe(60); // nenhum evento passou pelos dois publishers
    expect([...a.sends.values(), ...b.sends.values()].every((n) => n === 1)).toBe(true);
    expect(a.sends.size).toBeGreaterThan(0);
    expect(b.sends.size).toBeGreaterThan(0); // os dois trabalharam, em linhas diferentes
  });

  test('commit confirmado, processo morre antes de marcar publicado: outra instância republica com o mesmo eventId', async () => {
    const wallet = await newWallet(app, '100.00');
    await drain(new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl }));
    await app.processWager.execute(command(wallet, 'WIN', { amount: '5.00' }), { correlationId: 'corr-crash' });

    // Instância 1: envia para o SQS e "morre" antes do COMMIT que marca published_at.
    const crashing: UnitOfWork = {
      run: (work) =>
        app.uow.run(async (repos) => {
          await work(repos);
          throw new Error('process died before commit');
        }),
    };
    const first = countingClient(q.sqs);
    await expect(new OutboxPublisher(crashing, first.client, { eventsQueueUrl: q.eventsUrl }).publishBatch()).rejects.toThrow();
    expect(first.sends.size).toBe(2);
    expect(await pendingCount()).toBe(2); // nada foi marcado: a transação voltou

    // Instância 2 assume e publica de novo, com os mesmos ids.
    const second = countingClient(q.sqs);
    await drain(new OutboxPublisher(app.uow, second.client, { eventsQueueUrl: q.eventsUrl }));
    expect(await pendingCount()).toBe(0);
    expect([...second.sends.keys()].sort()).toEqual([...first.sends.keys()].sort());

    // Publicação duplicada é segura: o eventId é o mesmo (e o FIFO deduplica pelo MessageDeduplicationId).
    const delivered = (await receiveAll(q.sqs, q.eventsUrl, 1))
      .map((m) => JSON.parse(m.Body!))
      .filter((e) => e.correlationId === 'corr-crash');
    expect(delivered).toHaveLength(2);
    expect(new Set(delivered.map((e) => e.eventId)).size).toBe(2);
  });

  test('falha ao publicar: tentativa contada, backoff agendado e erro registrado; depois publica', async () => {
    const wallet = await newWallet(app, '100.00');
    await drain(new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl }));
    await app.processWager.execute(command(wallet, 'LOSS', { amount: '0.00' }), { correlationId: 'corr-retry' });

    const flaky = countingClient(q.sqs, { failFirst: 1 });
    const publisher = new OutboxPublisher(app.uow, flaky.client, { eventsQueueUrl: q.eventsUrl });
    const before = Date.now();
    await publisher.publishBatch();
    const [row] = await db.orm.em
      .fork()
      .execute<Array<{ attempts: number; next_attempt_at: Date; last_error: string; published_at: Date | null }>>(
        `select attempts, next_attempt_at, last_error, published_at from outbox_messages where payload->>'correlationId' = 'corr-retry'`,
      );
    expect(row).toMatchObject({ attempts: 1, last_error: 'sqs unavailable', published_at: null });
    expect(new Date(row!.next_attempt_at).getTime()).toBeGreaterThan(before);

    // Antes do backoff vencer, não é pego de novo.
    expect(await publisher.publishBatch()).toBe(0);
    await Bun.sleep(1_100);
    expect(await publisher.publishBatch()).toBe(1);
    expect(await pendingCount()).toBe(0);
  });

  test('outbox lag: quantidade pendente e idade da mais antiga', async () => {
    const wallet = await newWallet(app, '100.00');
    await drain(new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl }));
    await app.processWager.execute(command(wallet, 'LOSS', { amount: '0.00' }));
    await Bun.sleep(200);
    const stats = await app.uow.run(({ outbox }) => outbox.pendingStats(new Date()));
    expect(stats.pending).toBe(1);
    expect(stats.oldestAgeMs).toBeGreaterThanOrEqual(150);
  });
});
