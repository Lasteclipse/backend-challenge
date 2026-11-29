import { HouseAccount } from '../../../src/domain/ledger/journal-entry.ts';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Money } from '../../../src/domain/shared/money.ts';
import { LedgerDirection } from '../../../src/domain/wallet/wallet-ledger-entry.ts';
import {
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
} from '../../../src/domain/wagering/wager-transaction.ts';
import { FailureCode } from '../../../src/domain/wagering/failure-code.ts';
import {
  ConcurrentWalletUpdateError,
  TransactionAlreadyFinalizedError,
} from '../../../src/infrastructure/persistence/pg-repositories.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { NOW, providerTx, repos, seedWallet } from '../support/seed.ts';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase('repositories');
});
afterAll(async () => {
  await db.destroy();
});

const fork = () => db.orm.em.fork();
const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

/** Debita/credita e grava wallet + transação + lançamento numa transação. */
async function move(walletId: string, kind: Kind.Bet | Kind.Win, amount: string) {
  return fork().transactional(async (em) => {
    const r = repos(em);
    const wallet = (await r.wallets.findById(walletId, { forUpdate: true }))!;
    const tx = providerTx(wallet, kind, { amount });
    const before = wallet.version;
    const entry = kind === Kind.Bet ? wallet.debit(tx.money, tx.id, NOW) : wallet.credit(tx.money, tx.id, NOW);
    tx.markProcessed(undefined, NOW);
    await r.transactions.insert(tx, NOW);
    await r.wallets.saveBalance(wallet, before);
    await r.ledger.insert(entry, HouseAccount.Wagering);
    return { tx, entry };
  });
}

describe('Ida e volta registro ⇄ domínio', () => {
  test('wallet, transação e lançamento voltam iguais', async () => {
    const { walletId, opening } = await seedWallet(fork(), '1000.00');
    const r = repos(fork());

    const wallet = (await r.wallets.findById(walletId))!;
    expect(wallet.balance.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });
    expect(wallet.version).toBe(1);
    expect(wallet.createdAt).toEqual(NOW);

    const tx = (await r.transactions.findById(opening!.id))!;
    expect(tx.kind).toBe(Kind.Opening);
    expect(tx.status).toBe(Status.Processed);
    expect(tx.money.equals(brl('1000.00'))).toBe(true);
    expect(tx.processedAt).toEqual(NOW);

    const { entries } = await r.ledger.listByWallet(walletId, { limit: 10 });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.direction).toBe(LedgerDirection.Credit);
    expect(entries[0]!.walletVersion).toBe(1);
    expect(entries[0]!.isBalanced()).toBe(true);
  });

  test('busca por idempotency key e por (provider, id externo)', async () => {
    const { wallet } = await seedWallet(fork(), '0.00');
    const tx = providerTx(wallet, Kind.Loss, { externalId: 'lookup-1' });
    await repos(fork()).transactions.insert(tx, NOW);
    const r = repos(fork());
    expect((await r.transactions.findByIdempotencyKey('provider-a', 'provider-a:lookup-1'))?.id).toBe(tx.id);
    expect((await r.transactions.findByProviderExternalId('provider-a', 'lookup-1'))?.id).toBe(tx.id);
    expect(await r.transactions.findByProviderExternalId('provider-b', 'lookup-1')).toBeUndefined();
  });

  test('busca wallet por jogador e moeda', async () => {
    const { playerId, walletId } = await seedWallet(fork(), '0.00');
    expect((await repos(fork()).wallets.findByPlayerAndCurrency(playerId, 'BRL'))?.id).toBe(walletId);
    expect(await repos(fork()).wallets.findByPlayerAndCurrency(playerId, 'USD')).toBeUndefined();
  });
});

describe('Gravação condicionada', () => {
  test('saveBalance com version desatualizada é recusado', async () => {
    const { walletId } = await seedWallet(fork(), '100.00');
    await move(walletId, Kind.Bet, '10.00'); // version 1 → 2
    await expect(
      fork().transactional(async (em) => {
        const r = repos(em);
        const wallet = (await r.wallets.findById(walletId))!;
        const tx = providerTx(wallet, Kind.Bet, { amount: '10.00' });
        wallet.debit(tx.money, tx.id, NOW);
        await r.wallets.saveBalance(wallet, 1); // esperava 1, mas está em 2
      }),
    ).rejects.toThrow(ConcurrentWalletUpdateError);
  });

  test('saveStatus não altera transação já terminal', async () => {
    const { wallet } = await seedWallet(fork(), '0.00');
    const tx = providerTx(wallet, Kind.Bet);
    tx.reject(FailureCode.InsufficientFunds);
    await repos(fork()).transactions.insert(tx, NOW);
    await expect(repos(fork()).transactions.saveStatus(tx, NOW)).rejects.toThrow(TransactionAlreadyFinalizedError);
  });

  test('saveStatus grava PENDING → PENDING_REFERENCE → PROCESSED', async () => {
    const { wallet } = await seedWallet(fork(), '0.00');
    const tx = providerTx(wallet, Kind.Loss, { amount: '0.00' });
    await repos(fork()).transactions.insert(tx, NOW);
    tx.markProcessed(undefined, NOW);
    await repos(fork()).transactions.saveStatus(tx, NOW);
    expect((await repos(fork()).transactions.findById(tx.id))?.status).toBe(Status.Processed);
  });
});

describe('Ledger', () => {
  test('paginação por cursor em ordem cronológica, sem repetir nem pular', async () => {
    const { walletId } = await seedWallet(fork(), '100.00');
    for (const amount of ['1.00', '2.00', '3.00', '4.00']) await move(walletId, Kind.Win, amount);

    const seen: string[] = [];
    let afterVersion: number | undefined;
    let pages = 0;
    do {
      const page = await repos(fork()).ledger.listByWallet(walletId, { afterVersion, limit: 2 });
      seen.push(...page.entries.map((e) => e.money.toJSON().amount));
      afterVersion = page.nextAfterVersion;
      pages += 1;
    } while (afterVersion !== undefined);
    // Todos os lançamentos têm o mesmo created_at (NOW): a ordem vem da walletVersion.
    expect(seen).toEqual(['100.00', '1.00', '2.00', '3.00', '4.00']);
    expect(pages).toBe(3);
  });

  test('saldo reconstruído pelo ledger bate com o saldo da wallet', async () => {
    const { walletId } = await seedWallet(fork(), '100.00');
    await move(walletId, Kind.Bet, '30.00');
    await move(walletId, Kind.Win, '12.34');
    await move(walletId, Kind.Bet, '0.01');
    const r = repos(fork());
    const wallet = (await r.wallets.findById(walletId))!;
    const rebuilt = await r.ledger.reconstructBalance(walletId, 'BRL');
    expect(wallet.balance.toJSON().amount).toBe('82.33');
    expect(rebuilt.balance.equals(wallet.balance)).toBe(true);
    expect(rebuilt.entries).toBe(4);
  });

  test('isReversed reconhece REFUND processado', async () => {
    const { walletId } = await seedWallet(fork(), '100.00');
    const { tx: bet } = await move(walletId, Kind.Bet, '25.00');
    const r = repos(fork());
    expect(await r.transactions.isReversed(bet.id)).toBe(false);
    const wallet = (await r.wallets.findById(walletId))!;
    const refund = providerTx(wallet, Kind.Refund, { reference: bet.externalTransactionId });
    refund.markProcessed(bet.id, NOW);
    await r.transactions.insert(refund, NOW);
    expect(await repos(fork()).transactions.isReversed(bet.id)).toBe(true);
  });
});

describe('Lock por wallet (SELECT … FOR UPDATE)', () => {
  test('a segunda transação espera a primeira terminar e lê o saldo já atualizado', async () => {
    const { walletId } = await seedWallet(fork(), '100.00');
    const timeline: string[] = [];
    let releaseFirst!: () => void;
    const firstHoldsLock = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstLocked!: () => void;
    const lockAcquired = new Promise<void>((resolve) => (firstLocked = resolve));

    const first = fork().transactional(async (em) => {
      const r = repos(em);
      const wallet = (await r.wallets.findById(walletId, { forUpdate: true }))!;
      timeline.push('A travou');
      firstLocked();
      await firstHoldsLock;
      const tx = providerTx(wallet, Kind.Bet, { amount: '80.00' });
      const entry = wallet.debit(tx.money, tx.id, NOW);
      tx.markProcessed(undefined, NOW);
      await r.transactions.insert(tx, NOW);
      await r.wallets.saveBalance(wallet, 1);
      await r.ledger.insert(entry, HouseAccount.Wagering);
      timeline.push('A commit');
    });

    await lockAcquired;
    const second = fork().transactional(async (em) => {
      const wallet = (await repos(em).wallets.findById(walletId, { forUpdate: true }))!;
      timeline.push(`B leu ${wallet.balance.toJSON().amount}`);
    });

    // B está bloqueado: dá tempo de sobra e confere que ainda não leu nada.
    await Bun.sleep(300);
    expect(timeline).toEqual(['A travou']);
    releaseFirst();
    await Promise.all([first, second]);
    expect(timeline).toEqual(['A travou', 'A commit', 'B leu 20.00']);
  });

  test('wallets diferentes não se bloqueiam', async () => {
    const a = await seedWallet(fork(), '100.00');
    const b = await seedWallet(fork(), '100.00');
    let releaseA!: () => void;
    const holdA = new Promise<void>((resolve) => (releaseA = resolve));
    let aLocked!: () => void;
    const aReady = new Promise<void>((resolve) => (aLocked = resolve));

    const lockA = fork().transactional(async (em) => {
      await repos(em).wallets.findById(a.walletId, { forUpdate: true });
      aLocked();
      await holdA;
    });
    await aReady;
    const startedB = performance.now();
    await fork().transactional(async (em) => {
      await repos(em).wallets.findById(b.walletId, { forUpdate: true });
    });
    expect(performance.now() - startedB).toBeLessThan(250);
    releaseA();
    await lockA;
  });
});
