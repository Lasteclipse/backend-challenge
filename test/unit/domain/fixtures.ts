import { Money } from '../../../src/domain/shared/money.ts';
import { Wallet } from '../../../src/domain/wallet/wallet.ts';
import type { WalletLedgerEntry } from '../../../src/domain/wallet/wallet-ledger-entry.ts';
import { computeWagerPayloadHash } from '../../../src/domain/wagering/payload-hash.ts';
import {
  WagerTransaction,
  WagerTransactionKind,
  type CreateWagerTransactionProps,
} from '../../../src/domain/wagering/wager-transaction.ts';
import { applyWagerTransaction } from '../../../src/domain/wagering/wager-processor.ts';

export const T0 = new Date('2026-07-29T15:00:00.000Z');
export const PLAYER = '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1';
export const WALLET = '0192f291-27dd-7d3f-8071-5f8685deef37';
export const PROVIDER = 'provider-a';

export const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
export const usd = (amount: string) => Money.from({ amount, currency: 'USD' });

/** Wallet aberta com saldo inicial; devolve também o lançamento de abertura. */
export function openWallet(initial = '100.00', currency = 'BRL') {
  const { wallet, openingEntry } = Wallet.open({
    id: WALLET,
    playerId: PLAYER,
    initialBalance: Money.from({ amount: initial, currency }),
    openingTransactionId: 'opening-tx',
    at: T0,
  });
  const ledger: WalletLedgerEntry[] = openingEntry ? [openingEntry] : [];
  return { wallet, ledger };
}

let seq = 0;

type TxOverrides = Partial<Omit<CreateWagerTransactionProps, 'money'>> & { amount?: string; currency?: string };

/** Transação de provedor com valores padrão coerentes; o hash é calculado de verdade. */
export function makeTx(kind: WagerTransactionKind, overrides: TxOverrides = {}): WagerTransaction {
  seq += 1;
  const externalTransactionId = overrides.externalTransactionId ?? `tx-${seq}`;
  const providerId = overrides.providerId ?? PROVIDER;
  const money = Money.from({ amount: overrides.amount ?? '25.00', currency: overrides.currency ?? 'BRL' });
  const base = {
    providerId,
    externalTransactionId,
    playerId: overrides.playerId ?? PLAYER,
    walletId: overrides.walletId ?? WALLET,
    roundId: overrides.roundId ?? 'round-987',
    gameId: overrides.gameId ?? 'fortune-chimp',
    kind,
    referenceExternalTransactionId: overrides.referenceExternalTransactionId,
  };
  return WagerTransaction.create({
    ...base,
    money,
    idempotencyKey: overrides.idempotencyKey ?? `${providerId}:${externalTransactionId}`,
    payloadHash: overrides.payloadHash ?? computeWagerPayloadHash({ ...base, money: money.toJSON() }),
    at: overrides.at ?? T0,
  });
}

/** Cria e já aplica uma transação, acumulando o lançamento (se houver) no ledger. */
export function processTx(
  wallet: Wallet,
  ledger: WalletLedgerEntry[],
  tx: WagerTransaction,
  extra: { reference?: WagerTransaction; referenceAlreadyReversed?: boolean } = {},
) {
  const outcome = applyWagerTransaction({ transaction: tx, wallet, at: T0, ...extra });
  if (outcome.status === 'PROCESSED' && outcome.entry) ledger.push(outcome.entry);
  return outcome;
}

/** Saldo reconstruído somando o ledger: a invariante final de todos os testes. */
export function ledgerBalance(ledger: readonly WalletLedgerEntry[], currency = 'BRL'): Money {
  return ledger.reduce((acc, e) => acc.add(e.signedAmount()), Money.zero(currency));
}
