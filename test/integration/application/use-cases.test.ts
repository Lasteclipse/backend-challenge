import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  IdempotencyConflictError,
  TransientInfrastructureError,
  WalletAlreadyExistsError,
  WalletNotFoundError,
} from '../../../src/application/errors.ts';
import { InvalidArgumentError, InvalidMoneyError } from '../../../src/domain/shared/domain-error.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { buildApp, command, expectConsistent, newWallet, statusCounts } from '../support/app.ts';
import { repos } from '../support/seed.ts';

let db: TestDatabase;
let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  db = await createTestDatabase('use_cases');
  app = buildApp(db.orm);
});
afterAll(async () => {
  await db.destroy();
});

describe('Criar wallet', () => {
  test('saldo inicial gera OPENING e lançamento na mesma transação; version 1', async () => {
    const view = await newWallet(app, '1000.00');
    expect(view.balance).toEqual({ amount: '1000.00', currency: 'BRL' });
    expect(view.version).toBe(1);
    const { entries } = await expectConsistent(db.orm, view.id);
    expect(entries).toHaveLength(1);
  });

  test('saldo inicial zero: sem lançamento', async () => {
    const view = await newWallet(app, '0.00');
    const { entries } = await expectConsistent(db.orm, view.id);
    expect(entries).toHaveLength(0);
  });

  test('wallet duplicada para o mesmo jogador e moeda é conflito', async () => {
    const view = await newWallet(app, '10.00');
    await expect(
      app.createWallet.execute({ playerId: view.playerId, initialBalance: { amount: '5.00', currency: 'BRL' } }),
    ).rejects.toThrow(WalletAlreadyExistsError);
  });

  test('10 criações simultâneas para o mesmo jogador: exatamente uma vence', async () => {
    const playerId = `player-race-${Date.now()}`;
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        app.createWallet.execute({ playerId, initialBalance: { amount: '50.00', currency: 'BRL' } }),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const conflicts = results.filter(
      (r) => r.status === 'rejected' && r.reason instanceof WalletAlreadyExistsError,
    );
    expect(ok).toHaveLength(1);
    expect(conflicts).toHaveLength(9);
  });
});

describe('Processar transação: idempotência', () => {
  test('replay devolve o resultado original, com o saldo daquele momento', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '25.00' });
    const first = await app.processWager.execute(bet);
    expect(first).toMatchObject({ status: 'PROCESSED', balance: { amount: '75.00' }, idempotentReplay: false });

    await app.processWager.execute(command(wallet, 'BET', { amount: '10.00' })); // saldo agora 65.00

    const replay = await app.processWager.execute(bet);
    expect(replay).toEqual({ ...first, idempotentReplay: true });
    expect(replay.balance.amount).toBe('75.00');
    await expectConsistent(db.orm, wallet.id);
  });

  test('replay de uma rejeição devolve a mesma rejeição', async () => {
    const wallet = await newWallet(app, '10.00');
    const bet = command(wallet, 'BET', { amount: '25.00' });
    const first = await app.processWager.execute(bet);
    expect(first).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS', balance: { amount: '10.00' } });
    await app.processWager.execute(command(wallet, 'WIN', { amount: '100.00' }));
    // Mesmo com saldo suficiente agora, o replay não reprocessa: devolve a decisão original.
    expect(await app.processWager.execute(bet)).toEqual({ ...first, idempotentReplay: true });
  });

  test('mesma key com payload diferente é conflito, não replay', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '25.00' });
    await app.processWager.execute(bet);
    await expect(app.processWager.execute({ ...bet, money: { amount: '30.00', currency: 'BRL' } })).rejects.toThrow(
      IdempotencyConflictError,
    );
    await expectConsistent(db.orm, wallet.id);
  });

  test('mesmo provider + id externo com outra key também é conflito', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET');
    await app.processWager.execute(bet);
    await expect(app.processWager.execute({ ...bet, idempotencyKey: 'other-key' })).rejects.toThrow(
      IdempotencyConflictError,
    );
  });
});

describe('Processar transação: validação e erros', () => {
  test('payload inválido é recusado antes de tocar o banco', async () => {
    const wallet = await newWallet(app, '100.00');
    await expect(
      app.processWager.execute(command(wallet, 'BET', { money: { amount: '1e5', currency: 'BRL' } })),
    ).rejects.toThrow(InvalidMoneyError);
    await expect(app.processWager.execute(command(wallet, 'OPENING'))).rejects.toThrow(InvalidArgumentError);
    await expect(app.processWager.execute(command(wallet, 'REFUND'))).rejects.toThrow(InvalidArgumentError);
    expect(await statusCounts(db.orm, wallet.id)).toEqual({});
  });

  test('wallet inexistente', async () => {
    const wallet = await newWallet(app, '100.00');
    await expect(
      app.processWager.execute(command(wallet, 'BET', { walletId: '01900000-0000-7000-8000-000000000000' })),
    ).rejects.toThrow(WalletNotFoundError);
  });

  test('lock demorado vira falha transitória e nada é gravado', async () => {
    const wallet = await newWallet(app, '100.00');
    const impatient = buildApp(db.orm, { lockTimeoutMs: 150 });
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = db.orm.em.fork().transactional(async (em) => {
      await repos(em).wallets.findById(wallet.id, { forUpdate: true });
      locked();
      await hold;
    });
    await isLocked;
    const bet = command(wallet, 'BET');
    try {
      const err = await impatient.processWager.execute(bet).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(TransientInfrastructureError);
      expect((err as TransientInfrastructureError).reason).toBe('LOCK_TIMEOUT');
    } finally {
      release();
      await holder;
    }
    expect(await statusCounts(db.orm, wallet.id)).toEqual({});
    // Reenviar depois é seguro e processa normalmente.
    expect((await app.processWager.execute(bet)).status).toBe('PROCESSED');
  });
});

describe('Processar transação: referências', () => {
  test('REFUND antes da BET fica pendente e é resolvido quando a BET chega', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '25.00' });
    const refund = command(wallet, 'REFUND', {
      amount: '25.00',
      referenceExternalTransactionId: bet.externalTransactionId,
    });

    const pending = await app.processWager.execute(refund);
    expect(pending).toMatchObject({ status: 'PENDING_REFERENCE', balance: { amount: '100.00' } });

    expect((await app.processWager.execute(bet)).status).toBe('PROCESSED');
    // A BET resolveu o REFUND na mesma transação: saldo voltou a 100.
    const replay = await app.processWager.execute(refund);
    expect(replay).toMatchObject({ status: 'PROCESSED', idempotentReplay: true });
    expect(await statusCounts(db.orm, wallet.id)).toEqual({ PROCESSED: 2 });
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('100.00');
  });

  test('referência que nunca chega: o worker desiste com REFERENCE_NOT_FOUND', async () => {
    const wallet = await newWallet(app, '100.00');
    const rb = command(wallet, 'ROLLBACK', { referenceExternalTransactionId: 'never-arrives' });
    const pending = await app.processWager.execute(rb);
    expect(pending.status).toBe('PENDING_REFERENCE');

    expect((await app.resolvePending.execute(pending.transactionId, { giveUp: false })).status).toBe(
      'PENDING_REFERENCE',
    );
    const final = await app.resolvePending.execute(pending.transactionId, { giveUp: true });
    expect(final).toMatchObject({ status: 'REJECTED', failureCode: 'REFERENCE_NOT_FOUND' });
    await expectConsistent(db.orm, wallet.id);
  });

  test('ROLLBACK de WIN sem saldo: REVERSAL_WOULD_OVERDRAW, auditável', async () => {
    const wallet = await newWallet(app, '0.00');
    const win = command(wallet, 'WIN', { amount: '50.00' });
    await app.processWager.execute(win);
    await app.processWager.execute(command(wallet, 'BET', { amount: '40.00' }));
    const rb = await app.processWager.execute(
      command(wallet, 'ROLLBACK', { amount: '50.00', referenceExternalTransactionId: win.externalTransactionId }),
    );
    expect(rb).toMatchObject({ status: 'REJECTED', failureCode: 'REVERSAL_WOULD_OVERDRAW', balance: { amount: '10.00' } });
    await expectConsistent(db.orm, wallet.id);
  });

  test('REFUND duplicado da mesma BET (outra key): ALREADY_REVERSED', async () => {
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '25.00' });
    await app.processWager.execute(bet);
    const refund = (ext: string) =>
      command(wallet, 'REFUND', { amount: '25.00', externalTransactionId: ext, referenceExternalTransactionId: bet.externalTransactionId });
    expect((await app.processWager.execute(refund('refund-1'))).status).toBe('PROCESSED');
    expect(await app.processWager.execute(refund('refund-2'))).toMatchObject({
      status: 'REJECTED',
      failureCode: 'ALREADY_REVERSED',
    });
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('100.00');
  });
});
