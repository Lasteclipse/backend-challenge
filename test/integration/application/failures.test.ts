import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildOrmConfig } from '../../../src/infrastructure/persistence/mikro-orm.config.ts';
import { IdempotencyConflictError } from '../../../src/application/errors.ts';
import { InvalidArgumentError } from '../../../src/domain/shared/domain-error.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { buildApp, command, expectConsistent, newWallet, statusCounts } from '../support/app.ts';

/**
 * Falhas e casos de borda: processo morto no meio da transação, reinício,
 * operações que chegam erradas e as brechas corrigidas na revisão.
 */

let db: TestDatabase;
let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  db = await createTestDatabase('failures');
  app = buildApp(db.orm);
});
afterAll(async () => {
  await db.destroy();
});

describe('Processo morto no meio da transação', () => {
  test('SIGKILL antes do COMMIT: nada é gravado, o lock é solto e o sistema segue', async () => {
    const wallet = await newWallet(app, '100.00');
    const child = Bun.spawn(['bun', 'test/integration/support/crash-holder.ts'], {
      env: { ...process.env, DB_URL: db.url, WALLET_ID: wallet.id, PLAYER_ID: wallet.playerId },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    // Espera o filho avisar que travou a wallet e gravou (sem commit).
    const reader = child.stdout.getReader();
    let out = '';
    while (!out.includes('LOCKED')) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`o processo terminou antes de travar: ${await new Response(child.stderr).text()}`);
      out += new TextDecoder().decode(value);
    }

    // Enquanto o filho segura o lock, uma operação nessa wallet espera.
    const waiting = app.processWager.execute(command(wallet, 'BET', { amount: '50.00' }));
    await Bun.sleep(200);
    child.kill('SIGKILL');
    await child.exited;

    // Morto o processo, o PostgreSQL desfaz a transação dele e solta o lock.
    const result = await waiting;
    expect(result).toMatchObject({ status: 'PROCESSED', balance: { amount: '50.00' } });
    const crashed = await db.orm.em
      .fork()
      .execute(`select 1 from wager_transactions where external_transaction_id = 'crashed-bet'`);
    expect(crashed).toHaveLength(0);
    const { wallet: w, entries } = await expectConsistent(db.orm, wallet.id);
    expect(w.version).toBe(2);
    expect(entries).toHaveLength(2);
  });
});

describe('Reinício do serviço', () => {
  test('outra instância do ORM (novo processo lógico) vê o estado consistente e continua', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '30.00' });
    await app.processWager.execute(bet);

    const restarted = await MikroORM.init(buildOrmConfig(db.url, { pool: { min: 1, max: 5 } }));
    try {
      const app2 = buildApp(restarted);
      // Replay depois do reinício: idempotência é persistente, não em memória.
      expect(await app2.processWager.execute(bet)).toMatchObject({ idempotentReplay: true, balance: { amount: '70.00' } });
      await app2.processWager.execute(command(wallet, 'WIN', { amount: '5.00' }));
      await expectConsistent(restarted, wallet.id);
    } finally {
      await restarted.close(true);
    }
  });

  test('todas as wallets do banco batem com o ledger', async () => {
    const rows = await db.orm.em.fork().execute<Array<{ id: string }>>(`select id from wallets`);
    expect(rows.length).toBeGreaterThan(0);
    for (const { id } of rows) await expectConsistent(db.orm, id);
  });
});

describe('Brechas corrigidas na revisão', () => {
  test('replay de operação em outra moeda devolve o saldo da wallet na moeda da wallet', async () => {
    const wallet = await newWallet(app, '100.00');
    const usdBet = command(wallet, 'BET', { money: { amount: '10.00', currency: 'USD' } });
    const first = await app.processWager.execute(usdBet);
    expect(first).toMatchObject({ status: 'REJECTED', failureCode: 'CURRENCY_MISMATCH', balance: { amount: '100.00', currency: 'BRL' } });
    expect(await app.processWager.execute(usdBet)).toEqual({ ...first, idempotentReplay: true });
  });

  test('crédito que estouraria numeric(20,2): REJECTED com BALANCE_LIMIT_EXCEEDED, sem erro de banco', async () => {
    const wallet = await newWallet(app, '999999999999999999.00');
    const out = await app.processWager.execute(command(wallet, 'WIN', { amount: '1.00' }));
    expect(out).toMatchObject({ status: 'REJECTED', failureCode: 'BALANCE_LIMIT_EXCEEDED' });
    await expectConsistent(db.orm, wallet.id);
  });

  test('worker desiste de dois ROLLBACK presos um no outro: REFERENCE_NOT_PROCESSED', async () => {
    const wallet = await newWallet(app, '100.00');
    const a = command(wallet, 'ROLLBACK', { externalTransactionId: `rb-a-${wallet.id}`, referenceExternalTransactionId: `rb-b-${wallet.id}` });
    const b = command(wallet, 'ROLLBACK', { externalTransactionId: `rb-b-${wallet.id}`, referenceExternalTransactionId: `rb-a-${wallet.id}` });
    const ra = await app.processWager.execute(a);
    const rb = await app.processWager.execute(b);
    expect([ra.status, rb.status]).toEqual(['PENDING_REFERENCE', 'PENDING_REFERENCE']);

    const finalA = await app.resolvePending.execute(ra.transactionId, { giveUp: true });
    expect(finalA).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_NOT_PROCESSED' });
    // Com A rejeitado, B agora tem referência terminal (e não processada).
    const finalB = await app.resolvePending.execute(rb.transactionId, { giveUp: false });
    expect(finalB).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_NOT_PROCESSED' });
    await expectConsistent(db.orm, wallet.id);
  });

  test('identificador gigante é recusado antes de tocar o banco', async () => {
    const wallet = await newWallet(app, '100.00');
    await expect(
      app.processWager.execute(command(wallet, 'BET', { idempotencyKey: 'k'.repeat(10_000) })),
    ).rejects.toThrow(InvalidArgumentError);
    expect(await statusCounts(db.orm, wallet.id)).toEqual({});
  });

  test('worker em transação já resolvida devolve o estado atual sem reprocessar', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '10.00' });
    const refund = command(wallet, 'REFUND', { amount: '10.00', referenceExternalTransactionId: bet.externalTransactionId });
    const pending = await app.processWager.execute(refund);
    await app.processWager.execute(bet); // resolve o refund na hora
    const again = await app.resolvePending.execute(pending.transactionId, { giveUp: true });
    expect(again).toMatchObject({ status: 'PROCESSED', idempotentReplay: true });
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('100.00');
  });
});

describe('Pegadinhas do enunciado (segunda revisão)', () => {
  test('mesma Idempotency-Key em provedores diferentes: espaços separados, sem vazar a transação do outro', async () => {
    const wallet = await newWallet(app, '100.00');
    const key = `shared-${wallet.id}`;
    const fromA = await app.processWager.execute(
      command(wallet, 'BET', { providerId: 'provider-a', externalTransactionId: 'ext-1', idempotencyKey: key, amount: '10.00' }),
    );
    const fromB = await app.processWager.execute(
      command(wallet, 'BET', { providerId: 'provider-b', externalTransactionId: 'ext-1', idempotencyKey: key, amount: '20.00' }),
    );
    // Cada provedor tem a sua operação, decidida de verdade (nenhum replay, nenhum conflito).
    expect(fromA).toMatchObject({ status: 'PROCESSED', idempotentReplay: false });
    expect(fromB).toMatchObject({ status: 'PROCESSED', idempotentReplay: false });
    expect(fromB.transactionId).not.toBe(fromA.transactionId);
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('70.00');
  });

  test('WIN de aposta já estornada: REFERENCE_REVERSED, sem crédito', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '20.00' });
    await app.processWager.execute(bet);
    await app.processWager.execute(
      command(wallet, 'REFUND', { amount: '20.00', referenceExternalTransactionId: bet.externalTransactionId }),
    );
    const win = await app.processWager.execute(
      command(wallet, 'WIN', { amount: '500.00', referenceExternalTransactionId: bet.externalTransactionId }),
    );
    expect(win).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_REVERSED' });
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('100.00');
  });

  test('replay de transação que estava pendente devolve o estado atual (já resolvida)', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '10.00' });
    const refund = command(wallet, 'REFUND', { amount: '10.00', referenceExternalTransactionId: bet.externalTransactionId });
    expect((await app.processWager.execute(refund)).status).toBe('PENDING_REFERENCE');
    await app.processWager.execute(bet);
    const replay = await app.processWager.execute(refund);
    expect(replay).toMatchObject({ status: 'PROCESSED', idempotentReplay: true, balance: { amount: '100.00' } });
  });
});

describe('Referências: casos de borda', () => {
  test('ROLLBACK do REFUND e depois novo REFUND da mesma BET: bloqueado (reversão única)', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '20.00' });
    await app.processWager.execute(bet);
    const refund = command(wallet, 'REFUND', { amount: '20.00', referenceExternalTransactionId: bet.externalTransactionId });
    await app.processWager.execute(refund);
    const rb = await app.processWager.execute(
      command(wallet, 'ROLLBACK', { amount: '20.00', referenceExternalTransactionId: refund.externalTransactionId }),
    );
    expect(rb.status).toBe('PROCESSED');
    const second = await app.processWager.execute(
      command(wallet, 'REFUND', { amount: '20.00', referenceExternalTransactionId: bet.externalTransactionId }),
    );
    expect(second).toMatchObject({ status: 'REJECTED', failureCode: 'ALREADY_REVERSED' });
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('80.00');
  });

  test('WIN referenciando BET rejeitada: REFERENCE_NOT_PROCESSED', async () => {
    const wallet = await newWallet(app, '5.00');
    const bet = command(wallet, 'BET', { amount: '20.00' });
    expect((await app.processWager.execute(bet)).status).toBe('REJECTED');
    const win = await app.processWager.execute(
      command(wallet, 'WIN', { amount: '40.00', referenceExternalTransactionId: bet.externalTransactionId }),
    );
    expect(win).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_NOT_PROCESSED' });
  });

  test('referência de outro provedor não é encontrada (isolamento por provider)', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { providerId: 'provider-a', amount: '10.00' });
    await app.processWager.execute(bet);
    const refundFromB = await app.processWager.execute(
      command(wallet, 'REFUND', { providerId: 'provider-b', amount: '10.00', referenceExternalTransactionId: bet.externalTransactionId }),
    );
    expect(refundFromB.status).toBe('PENDING_REFERENCE');
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('90.00');
  });
});

describe('Idempotência: corrida entre wallets diferentes', () => {
  test('mesma key enviada ao mesmo tempo para 2 wallets: uma decide, a outra é conflito', async () => {
    const w1 = await newWallet(app, '100.00');
    const w2 = await newWallet(app, '100.00');
    const key = `shared-key-${w1.id}`;
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        app.processWager.execute(
          command(i % 2 ? w1 : w2, 'BET', { externalTransactionId: key, idempotencyKey: key, amount: '10.00' }),
        ),
      ),
    );
    const fulfilled = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const rejected = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
    // Quem chegou primeiro decide; as iguais a ela são replay; as da outra wallet são conflito.
    expect(fulfilled.filter((r) => !r.idempotentReplay)).toHaveLength(1);
    expect(fulfilled.length + rejected.length).toBe(20);
    // Só conflito: nenhuma falha transitória, nenhum erro de banco vazando.
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    expect(rejected.every((e) => e instanceof IdempotencyConflictError)).toBe(true);
    await expectConsistent(db.orm, w1.id);
    await expectConsistent(db.orm, w2.id);
    const debits = (await statusCounts(db.orm, w1.id)).PROCESSED ?? 0;
    const debits2 = (await statusCounts(db.orm, w2.id)).PROCESSED ?? 0;
    expect(debits + debits2).toBe(1);
  });
});
