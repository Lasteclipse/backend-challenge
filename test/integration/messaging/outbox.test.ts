import { testTracing } from '../support/tracing.ts';
import { withSpan } from '../../../src/infrastructure/observability/tracing.ts';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { SendMessageBatchCommand, type SQSClient } from '@aws-sdk/client-sqs';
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

/**
 * Cliente SQS que conta os envios por eventId (o FIFO esconderia duplicatas na fila).
 * `failFirst`: a primeira chamada de lote falha inteira. `rejectIds`: o SQS
 * recusa só essas entradas do lote (falha parcial), aceitando as outras.
 */
function countingClient(real: SQSClient, opts: { failFirst?: number; rejectIds?: Set<string> } = {}) {
  const sends = new Map<string, number>();
  let failuresLeft = opts.failFirst ?? 0;
  const client = {
    send: async (cmd: unknown, o?: unknown) => {
      if (cmd instanceof SendMessageBatchCommand) {
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error('sqs unavailable');
        }
        const entries = cmd.input.Entries ?? [];
        const rejected = entries.filter((e) => opts.rejectIds?.has(e.Id!));
        const accepted = entries.filter((e) => !opts.rejectIds?.has(e.Id!));
        for (const e of accepted) sends.set(e.MessageDeduplicationId!, (sends.get(e.MessageDeduplicationId!) ?? 0) + 1);
        const out = accepted.length
          ? ((await (real.send as (c: unknown, o?: unknown) => Promise<unknown>)(
              new SendMessageBatchCommand({ ...cmd.input, Entries: accepted }),
              o,
            )) as { Successful?: unknown[] })
          : { Successful: [] };
        return {
          ...out,
          Failed: rejected.map((e) => ({ Id: e.Id, Code: 'InternalError', SenderFault: false, Message: 'rejected' })),
        };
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

  test('falha parcial do lote: só as entradas recusadas são reagendadas', async () => {
    const wallet = await newWallet(app, '100.00');
    await drain(new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl }));
    // 3 BETs = 6 eventos num único lote; o SQS recusa 2 deles.
    for (let i = 0; i < 3; i++) {
      await app.processWager.execute(command(wallet, 'BET', { amount: '1.00' }), { correlationId: 'corr-partial' });
    }
    const ids = (
      await db.orm.em
        .fork()
        .execute<Array<{ id: string }>>(`select id from outbox_messages where payload->>'correlationId' = 'corr-partial' order by id`)
    ).map((r) => r.id);
    expect(ids).toHaveLength(6);
    const rejected = new Set(ids.slice(0, 2));
    const partial = countingClient(q.sqs, { rejectIds: rejected });
    await new OutboxPublisher(app.uow, partial.client, { eventsQueueUrl: q.eventsUrl }).publishBatch();

    const rows = await db.orm.em
      .fork()
      .execute<Array<{ id: string; attempts: number; published: boolean }>>(
        `select id, attempts, published_at is not null as published from outbox_messages where payload->>'correlationId' = 'corr-partial'`,
      );
    for (const row of rows) {
      if (rejected.has(row.id)) expect(row).toMatchObject({ attempts: 1, published: false });
      else expect(row).toMatchObject({ attempts: 0, published: true });
    }
    expect(partial.sends.size).toBe(4);

    // Vencido o backoff, as recusadas são publicadas na próxima rodada.
    await Bun.sleep(1_100);
    await drain(new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl }));
    expect(await pendingCount()).toBe(0);
  });

  test('lote grande: 250 eventos publicados em poucas chamadas', async () => {
    const wallet = await newWallet(app, '1000.00');
    await drain(new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl }));
    await Promise.all(Array.from({ length: 125 }, () => app.processWager.execute(command(wallet, 'BET', { amount: '1.00' }))));
    expect(await pendingCount()).toBe(250);
    let calls = 0;
    const counting = {
      send: (cmd: unknown, o?: unknown) => {
        if (cmd instanceof SendMessageBatchCommand) calls += 1;
        return (q.sqs.send as (c: unknown, o?: unknown) => Promise<unknown>)(cmd, o);
      },
    } as unknown as SQSClient;
    await drain(new OutboxPublisher(app.uow, counting, { eventsQueueUrl: q.eventsUrl }));
    expect(await pendingCount()).toBe(0);
    expect(calls).toBe(25); // 250 / 10 por chamada
    await receiveAll(q.sqs, q.eventsUrl);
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

describe('Tracing na outbox', () => {
  test('o evento sai para o SQS com o traceparent de quem o gerou, e o span de publicação aponta para ele', async () => {
    testTracing();
    const q = await createTestQueues('outbox-trace');
    try {
      const publisher = new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl });
      await drain(publisher);
      await receiveAll(q.sqs, q.eventsUrl, 1);

      // A operação roda dentro de um span (como uma requisição HTTP).
      const wallet = await newWallet(app, '100.00');
      let originTraceId = '';
      let originSpanId = '';
      await withSpan('test.origin', {}, async (span) => {
        originTraceId = span.spanContext().traceId;
        originSpanId = span.spanContext().spanId;
        await app.processWager.execute(command(wallet, 'BET', { amount: '5.00' }), { correlationId: 'corr-trace' });
      });

      await drain(publisher);
      const events = await receiveAll(q.sqs, q.eventsUrl, 1);
      const mine = events.filter((m) => JSON.parse(m.Body!).correlationId === 'corr-trace');
      expect(mine.length).toBe(2);
      for (const m of mine) {
        // Mesmo trace; o span pai é o da operação de origem (a transação SQL dentro dela).
        expect(m.MessageAttributes?.traceparent?.StringValue).toContain(originTraceId);
      }
      const publish = testTracing()
        .getFinishedSpans()
        .filter((s) => s.name === 'outbox.publish')
        .find((s) => s.links.some((l) => l.context.traceId === originTraceId));
      expect(publish).toBeDefined();
      // O span de publicação é uma raiz própria (outro momento, talvez outra réplica), ligada por link.
      expect(publish!.spanContext().traceId).not.toBe(originTraceId);
      expect(originSpanId).toMatch(/^[0-9a-f]{16}$/);
    } finally {
      await q.destroy();
    }
  });

  test('o poll vazio do publisher não gera spans (sem ruído no Jaeger)', async () => {
    const exporter = testTracing();
    const q = await createTestQueues('outbox-quiet');
    try {
      const publisher = new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl });
      await drain(publisher);
      const before = exporter.getFinishedSpans().length;
      for (let i = 0; i < 5; i++) await publisher.publishBatch();
      expect(exporter.getFinishedSpans().length).toBe(before);
    } finally {
      await q.destroy();
    }
  });
});

describe('SQS que não responde', () => {
  test('envio pendurado vira falha comum: estoura o tempo, reagenda com backoff e solta a transação', async () => {
    // Cliente SQS que aceita a chamada e nunca responde (como uma conexão pendurada),
    // mas respeita o abortSignal, como o SDK real.
    const hangingSqs = {
      send: (_cmd: unknown, opts?: { abortSignal?: AbortSignal }) =>
        new Promise((_, reject) => {
          opts?.abortSignal?.addEventListener('abort', () => reject(new Error('Request aborted')));
        }),
    } as unknown as ConstructorParameters<typeof OutboxPublisher>[1];

    const q = await createTestQueues('outbox-hang');
    try {
      await drain(new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl }));
      const wallet = await newWallet(app, '100.00');
      await app.processWager.execute(command(wallet, 'BET', { amount: '1.00' }), { correlationId: 'corr-hang' });

      const publisher = new OutboxPublisher(app.uow, hangingSqs, { eventsQueueUrl: q.eventsUrl, sendTimeoutMs: 300 });
      const started = performance.now();
      await publisher.publishBatch();
      expect(performance.now() - started).toBeLessThan(3_000); // não ficou pendurado

      const rows = await db.orm.em.fork().execute<Array<{ attempts: number; next_attempt_at: Date | null; published_at: Date | null; last_error: string }>>(
        `select attempts, next_attempt_at, published_at, last_error from outbox_messages where payload->>'correlationId' = 'corr-hang'`,
      );
      expect(rows.length).toBe(2);
      for (const r of rows) {
        expect(r.published_at).toBeNull();
        expect(r.attempts).toBe(1);
        expect(r.next_attempt_at).not.toBeNull();
        expect(r.last_error).toMatch(/abort/i);
      }
      // Com o SQS de volta, o evento sai normalmente depois do backoff.
      // Fim do backoff para tudo o que ficou pendente (inclui os 2 eventos da abertura da carteira).
      await db.orm.em.fork().execute(`update outbox_messages set next_attempt_at = now() where published_at is null`);
      await drain(new OutboxPublisher(app.uow, q.sqs, { eventsQueueUrl: q.eventsUrl }));
      expect(await pendingCount()).toBe(0);
    } finally {
      await q.destroy();
    }
  });
});
