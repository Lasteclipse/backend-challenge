import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ResolvePendingTransactionUseCase } from '../../../src/application/use-cases/resolve-pending-transaction.ts';
import { ProcessWagerTransactionUseCase } from '../../../src/application/use-cases/process-wager-transaction.ts';
import { PendingReferenceWorker } from '../../../src/infrastructure/messaging/pending-reference-worker.ts';
import type { ReferenceRetryPolicy } from '../../../src/application/reference-retry-policy.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { buildApp, command, expectConsistent, newWallet } from '../support/app.ts';
import { eventually } from '../support/sqs.ts';

/** Worker agendado de PENDING_REFERENCE, contra PostgreSQL real. */

const fast: ReferenceRetryPolicy = { baseMs: 40, maxDelayMs: 200, maxAttempts: 3 };

let db: TestDatabase;
let app: ReturnType<typeof buildApp>;
let processWager: ProcessWagerTransactionUseCase;
let resolvePending: ResolvePendingTransactionUseCase;
beforeAll(async () => {
  db = await createTestDatabase('pending_worker');
  app = buildApp(db.orm);
  processWager = new ProcessWagerTransactionUseCase(app.uow, undefined, fast);
  resolvePending = new ResolvePendingTransactionUseCase(app.uow, undefined, fast);
});
afterAll(async () => {
  await db.destroy();
});

async function txRow(id: string) {
  const [row] = await db.orm.em
    .fork()
    .execute<Array<{ status: string; failure_code: string | null; reference_attempts: number }>>(
      `select status, failure_code, reference_attempts from wager_transactions where id = ?`,
      [id],
    );
  return row!;
}

describe('Worker de referências pendentes', () => {
  test('referência que nunca chega: tenta com backoff e desiste no limite com REFERENCE_NOT_FOUND + evento', async () => {
    const wallet = await newWallet(app, '100.00');
    const pending = await processWager.execute(command(wallet, 'ROLLBACK', { referenceExternalTransactionId: 'ghost' }));
    expect(pending.status).toBe('PENDING_REFERENCE');

    const worker = new PendingReferenceWorker(app.uow, resolvePending, { idleMs: 20 });
    worker.start();
    try {
      const final = await eventually(() => txRow(pending.transactionId), (r) => r.status === 'REJECTED', 10_000);
      expect(final).toMatchObject({ failure_code: 'REFERENCE_NOT_FOUND', reference_attempts: 2 });
    } finally {
      await worker.stop();
    }
    const events = await db.orm.em
      .fork()
      .execute<Array<{ event_type: string }>>(`select event_type from outbox_messages where aggregate_id = ? order by occurred_at`, [
        pending.transactionId,
      ]);
    expect(events.map((e) => e.event_type)).toEqual(['WagerTransactionPendingReference', 'WagerTransactionRejected']);
    await expectConsistent(db.orm, wallet.id);
  });

  test('referência chega entre tentativas: o worker aplica normalmente', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '10.00' });
    // A BET vai para OUTRA wallet do mesmo jogador? Não: mesmo wallet, mas processada só depois.
    const refund = await processWager.execute(
      command(wallet, 'REFUND', { amount: '10.00', referenceExternalTransactionId: bet.externalTransactionId }),
    );
    expect(refund.status).toBe('PENDING_REFERENCE');
    await processWager.execute(bet); // resolve na hora (mesma wallet)
    expect((await txRow(refund.transactionId)).status).toBe('PROCESSED');

    const worker = new PendingReferenceWorker(app.uow, resolvePending, { idleMs: 20 });
    expect(await worker.runOnce()).toBe(0); // nada pendente para ele
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('100.00');
  });

  test('dois workers ao mesmo tempo não pegam a mesma pendência', async () => {
    const wallet = await newWallet(app, '100.00');
    const pendings = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        processWager.execute(command(wallet, 'ROLLBACK', { referenceExternalTransactionId: `ghost-many-${i}` })),
      ),
    );
    await Bun.sleep(60); // vence a primeira espera
    const claimed: string[][] = [[], []];
    const claim = async (slot: number) =>
      app.uow.run(({ transactions }) =>
        transactions.claimDueReferenceRetries(new Date(), new Date(Date.now() + 30_000), 20),
      ).then((rows) => claimed[slot]!.push(...rows.map((r) => r.id)));
    await Promise.all([claim(0), claim(1)]);
    const all = [...claimed[0]!, ...claimed[1]!];
    expect(new Set(all).size).toBe(all.length); // nenhuma repetida
    expect(all.sort()).toEqual(pendings.map((p) => p.transactionId).sort());
  });
});
