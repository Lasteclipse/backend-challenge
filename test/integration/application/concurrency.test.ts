import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { buildApp, command, expectConsistent, newWallet, statusCounts } from '../support/app.ts';

/**
 * Concorrência real: as chamadas rodam ao mesmo tempo (Promise.all), cada uma
 * na sua conexão e na sua transação, contra o PostgreSQL de verdade.
 */

let db: TestDatabase;
let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  db = await createTestDatabase('concurrency', { poolMax: 30 });
  app = buildApp(db.orm);
});
afterAll(async () => {
  await db.destroy();
});

const debitsOf = (entries: Array<{ direction: string; transactionId: string }>) =>
  entries.filter((e) => e.direction === 'DEBIT');

describe('Concorrência', () => {
  test('a mesma aposta enviada 50 vezes em paralelo gera um único débito', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '25.00' });

    const results = await Promise.all(Array.from({ length: 50 }, () => app.processWager.execute(bet)));

    expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
    expect(results.filter((r) => !r.idempotentReplay)).toHaveLength(1);
    expect(results.filter((r) => r.idempotentReplay)).toHaveLength(49);
    expect(results.every((r) => r.status === 'PROCESSED' && r.balance.amount === '75.00')).toBe(true);

    const { entries, wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(debitsOf(entries)).toHaveLength(1);
    expect(w.balance.toJSON().amount).toBe('75.00');
  });

  test('cenário obrigatório: saldo 100.00, duas apostas de 80.00 simultâneas', async () => {
    // Repetido várias vezes para não depender de uma ordem de chegada específica.
    for (let round = 0; round < 10; round++) {
      const wallet = await newWallet(app, '100.00');
      const [a, b] = await Promise.all([
        app.processWager.execute(command(wallet, 'BET', { amount: '80.00' })),
        app.processWager.execute(command(wallet, 'BET', { amount: '80.00' })),
      ]);
      const statuses = [a!.status, b!.status].sort();
      expect(statuses).toEqual(['PROCESSED', 'REJECTED']);
      expect([a!, b!].find((r) => r.status === 'REJECTED')?.failureCode).toBe('INSUFFICIENT_FUNDS');

      const { entries, wallet: w } = await expectConsistent(db.orm, wallet.id);
      expect(w.balance.toJSON().amount).toBe('20.00');
      expect(debitsOf(entries)).toHaveLength(1);
    }
  });

  test('hot wallet: 100 apostas de 1.00 em paralelo com saldo 50.00', async () => {
    const wallet = await newWallet(app, '50.00');
    const results = await Promise.all(
      Array.from({ length: 100 }, () => app.processWager.execute(command(wallet, 'BET', { amount: '1.00' }))),
    );
    expect(results.filter((r) => r.status === 'PROCESSED')).toHaveLength(50);
    expect(results.filter((r) => r.status === 'REJECTED')).toHaveLength(50);
    expect(await statusCounts(db.orm, wallet.id)).toEqual({ PROCESSED: 50, REJECTED: 50 });
    const { wallet: w, entries } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.isZero()).toBe(true);
    expect(debitsOf(entries)).toHaveLength(50);
  });

  test('wallets distintas processadas em paralelo, cada uma correta', async () => {
    const wallets = await Promise.all(Array.from({ length: 15 }, () => newWallet(app, '100.00')));
    // 15 wallets × (8 BETs de 10.00 + 4 WINs de 5.00), tudo misturado e simultâneo.
    const ops = wallets.flatMap((w) => [
      ...Array.from({ length: 8 }, () => command(w, 'BET', { amount: '10.00' })),
      ...Array.from({ length: 4 }, () => command(w, 'WIN', { amount: '5.00' })),
    ]);
    ops.sort(() => Math.random() - 0.5);
    await Promise.all(ops.map((op) => app.processWager.execute(op)));

    for (const w of wallets) {
      const { wallet } = await expectConsistent(db.orm, w.id);
      // 100 − 8×10 + 4×5 = 40, independente da ordem (nenhuma BET falha: o saldo nunca passa de 100−80).
      expect(wallet.balance.toJSON().amount).toBe('40.00');
    }
  });

  test('REFUND e BET chegando juntos, em qualquer ordem: sempre resolve', async () => {
    const wallet = await newWallet(app, '1000.00');
    const pairs = Array.from({ length: 20 }, () => {
      const bet = command(wallet, 'BET', { amount: '10.00' });
      const refund = command(wallet, 'REFUND', {
        amount: '10.00',
        referenceExternalTransactionId: bet.externalTransactionId,
      });
      return [bet, refund] as const;
    });
    await Promise.all(pairs.flatMap(([bet, refund]) => [app.processWager.execute(refund), app.processWager.execute(bet)]));

    expect(await statusCounts(db.orm, wallet.id)).toEqual({ PROCESSED: 40 });
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('1000.00');
  });
});
