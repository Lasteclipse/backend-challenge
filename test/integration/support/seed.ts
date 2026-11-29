import { HouseAccount } from '../../../src/domain/ledger/journal-entry.ts';
import type { EntityManager } from '@mikro-orm/postgresql';
import { Money } from '../../../src/domain/shared/money.ts';
import { newId } from '../../../src/domain/shared/id.ts';
import { Wallet } from '../../../src/domain/wallet/wallet.ts';
import { computeWagerPayloadHash } from '../../../src/domain/wagering/payload-hash.ts';
import { WagerTransaction, WagerTransactionKind } from '../../../src/domain/wagering/wager-transaction.ts';
import {
  PgLedgerRepository,
  PgWagerTransactionRepository,
  PgWalletRepository,
} from '../../../src/infrastructure/persistence/pg-repositories.ts';

export const NOW = new Date('2026-07-29T15:00:00.000Z');

export function repos(em: EntityManager) {
  return {
    wallets: new PgWalletRepository(em),
    transactions: new PgWagerTransactionRepository(em),
    ledger: new PgLedgerRepository(em),
  };
}

/** Cria uma wallet válida (com OPENING e lançamento de abertura) numa transação. */
export async function seedWallet(em: EntityManager, initial = '100.00', currency = 'BRL') {
  const walletId = newId();
  const playerId = `player-${newId()}`;
  const money = Money.from({ amount: initial, currency });
  return em.transactional(async (tem) => {
    const r = repos(tem);
    const opening = money.isZero()
      ? undefined
      : WagerTransaction.opening({ walletId, playerId, money, at: NOW });
    const { wallet, openingEntry } = Wallet.open({
      id: walletId,
      playerId,
      initialBalance: money,
      openingTransactionId: opening?.id,
      at: NOW,
    });
    await r.wallets.insert(wallet);
    if (opening && openingEntry) {
      opening.markProcessed(undefined, NOW);
      await r.transactions.insert(opening, NOW);
      await r.ledger.insert(openingEntry, HouseAccount.Funding);
    }
    return { wallet, opening, walletId, playerId };
  });
}

/** Transação de provedor (ainda não persistida) para a wallet informada. */
export function providerTx(
  wallet: { id: string; playerId: string },
  kind: WagerTransactionKind,
  overrides: { amount?: string; reference?: string; externalId?: string; currency?: string } = {},
): WagerTransaction {
  const externalTransactionId = overrides.externalId ?? `ext-${newId()}`;
  const base = {
    providerId: 'provider-a',
    externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId: 'round-1',
    gameId: 'fortune-chimp',
    kind,
    referenceExternalTransactionId: overrides.reference,
  };
  const money = Money.from({ amount: overrides.amount ?? '25.00', currency: overrides.currency ?? 'BRL' });
  return WagerTransaction.create({
    ...base,
    money,
    idempotencyKey: `provider-a:${externalTransactionId}`,
    payloadHash: computeWagerPayloadHash({ ...base, money: money.toJSON() }),
    at: NOW,
  });
}
