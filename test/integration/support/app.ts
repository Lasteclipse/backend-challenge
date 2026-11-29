import { expect } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { newId } from '../../../src/domain/shared/id.ts';
import { PgUnitOfWork } from '../../../src/infrastructure/persistence/pg-unit-of-work.ts';
import { CreateWalletUseCase } from '../../../src/application/use-cases/create-wallet.ts';
import {
  ProcessWagerTransactionUseCase,
  type ProcessWagerCommand,
} from '../../../src/application/use-cases/process-wager-transaction.ts';
import { ResolvePendingTransactionUseCase } from '../../../src/application/use-cases/resolve-pending-transaction.ts';
import { repos } from './seed.ts';

/** Casos de uso reais ligados a um banco real. */
export function buildApp(orm: MikroORM, options: { lockTimeoutMs?: number } = {}) {
  const uow = new PgUnitOfWork(orm, options);
  return {
    uow,
    createWallet: new CreateWalletUseCase(uow),
    processWager: new ProcessWagerTransactionUseCase(uow),
    resolvePending: new ResolvePendingTransactionUseCase(uow),
  };
}

export async function newWallet(app: ReturnType<typeof buildApp>, initial: string, currency = 'BRL') {
  return app.createWallet.execute({
    playerId: `player-${newId()}`,
    initialBalance: { amount: initial, currency },
  });
}

/** Comando de provedor com valores padrão; `externalTransactionId` novo a cada chamada. */
export function command(
  wallet: { id: string; playerId: string },
  kind: string,
  overrides: Partial<ProcessWagerCommand> & { amount?: string } = {},
): ProcessWagerCommand {
  const externalTransactionId = overrides.externalTransactionId ?? `ext-${newId()}`;
  const providerId = overrides.providerId ?? 'provider-a';
  return {
    providerId,
    externalTransactionId,
    idempotencyKey: overrides.idempotencyKey ?? `${providerId}:${externalTransactionId}`,
    playerId: overrides.playerId ?? wallet.playerId,
    walletId: overrides.walletId ?? wallet.id,
    roundId: overrides.roundId ?? 'round-1',
    gameId: overrides.gameId ?? 'fortune-chimp',
    kind,
    money: overrides.money ?? { amount: overrides.amount ?? '25.00', currency: 'BRL' },
    referenceExternalTransactionId: overrides.referenceExternalTransactionId,
  };
}

/**
 * Invariante final de todos os testes:
 * saldo da wallet == saldo reconstruído pelo ledger, e version == nº de lançamentos
 * (wallet com saldo inicial; sem saldo inicial, version == nº de lançamentos + 1).
 */
export async function expectConsistent(orm: MikroORM, walletId: string) {
  const r = repos(orm.em.fork());
  const wallet = (await r.wallets.findById(walletId))!;
  const rebuilt = await r.ledger.reconstructBalance(walletId, wallet.currency);
  expect(rebuilt.balance.toJSON()).toEqual(wallet.balance.toJSON());
  expect(wallet.balance.isNegative()).toBe(false);
  const { entries } = await r.ledger.listByWallet(walletId, { limit: 100_000 });
  const opened = entries[0]?.walletVersion === 1;
  expect(wallet.version).toBe(opened ? entries.length : entries.length + 1);
  // Partidas dobradas: a conta da carteira repete o saldo, e o balancete da moeda soma zero.
  expect((await r.ledger.journalWalletBalance(walletId, wallet.currency)).toJSON()).toEqual(wallet.balance.toJSON());
  expect((await r.ledger.trialBalance(wallet.currency)).total.isZero()).toBe(true);
  return { wallet, entries };
}

/** Quantas transações por status existem na wallet. */
export async function statusCounts(orm: MikroORM, walletId: string): Promise<Record<string, number>> {
  const rows = await orm.em.fork().execute<Array<{ status: string; n: string }>>(
    `select status, count(*)::text as n from wager_transactions where wallet_id = ? and kind <> 'OPENING' group by status`,
    [walletId],
  );
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}
