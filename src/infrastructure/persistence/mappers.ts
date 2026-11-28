import { Money } from '../../domain/shared/money.ts';
import { Wallet } from '../../domain/wallet/wallet.ts';
import { LedgerDirection, WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry.ts';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../domain/wagering/wager-transaction.ts';
import type { FailureCode } from '../../domain/wagering/failure-code.ts';
import type { LedgerEntryRecord, WagerTransactionRecord, WalletRecord } from './schemas.ts';

/**
 * Conversão registro ⇄ domínio. A leitura usa sempre `rehydrate`, que
 * reconstrói o estado sem revalidar transições (o banco já garantiu a
 * consistência ao gravar).
 */

const money = (amount: string, currency: string) => Money.from({ amount, currency });
const amountOf = (m: Money) => m.toJSON().amount;

export function toWallet(r: WalletRecord): Wallet {
  return Wallet.rehydrate({
    id: r.id,
    playerId: r.playerId,
    currency: r.currency,
    balance: money(r.balance, r.currency),
    version: r.version,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  });
}

export function fromWallet(w: Wallet): WalletRecord {
  return {
    id: w.id,
    playerId: w.playerId,
    currency: w.currency,
    balance: amountOf(w.balance),
    version: w.version,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

export function toWagerTransaction(r: WagerTransactionRecord): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: r.id,
    providerId: r.providerId,
    externalTransactionId: r.externalTransactionId,
    idempotencyKey: r.idempotencyKey,
    payloadHash: r.payloadHash,
    walletId: r.walletId,
    playerId: r.playerId,
    roundId: r.roundId,
    gameId: r.gameId,
    kind: r.kind as WagerTransactionKind,
    money: money(r.amount, r.currency),
    referenceExternalTransactionId: r.referenceExternalTransactionId ?? undefined,
    createdAt: r.createdAt,
    status: r.status as WagerTransactionStatus,
    referenceTransactionId: r.referenceTransactionId ?? undefined,
    failureCode: (r.failureCode ?? undefined) as FailureCode | undefined,
    processedAt: r.processedAt ?? undefined,
  });
}

export function fromWagerTransaction(
  tx: WagerTransaction,
  updatedAt: Date,
  observedBalance?: Money,
): WagerTransactionRecord {
  return {
    id: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    idempotencyKey: tx.idempotencyKey,
    payloadHash: tx.payloadHash,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    amount: amountOf(tx.money),
    currency: tx.money.currency,
    referenceExternalTransactionId: tx.referenceExternalTransactionId ?? null,
    referenceTransactionId: tx.referenceTransactionId ?? null,
    status: tx.status,
    failureCode: tx.failureCode ?? null,
    observedBalance: observedBalance ? amountOf(observedBalance) : null,
    createdAt: tx.createdAt,
    processedAt: tx.processedAt ?? null,
    updatedAt,
  };
}

export function toLedgerEntry(r: LedgerEntryRecord): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({
    id: r.id,
    walletId: r.walletId,
    transactionId: r.transactionId,
    walletVersion: r.walletVersion,
    direction: r.direction as LedgerDirection,
    money: money(r.amount, r.currency),
    balanceBefore: money(r.balanceBefore, r.currency),
    balanceAfter: money(r.balanceAfter, r.currency),
    createdAt: r.createdAt,
  });
}

export function fromLedgerEntry(e: WalletLedgerEntry): LedgerEntryRecord {
  return {
    id: e.id,
    walletId: e.walletId,
    transactionId: e.transactionId,
    walletVersion: e.walletVersion,
    direction: e.direction,
    amount: amountOf(e.money),
    currency: e.money.currency,
    balanceBefore: amountOf(e.balanceBefore),
    balanceAfter: amountOf(e.balanceAfter),
    createdAt: e.createdAt,
  };
}

/** Status a partir dos quais uma transação ainda pode mudar. */
export const NON_TERMINAL_STATUSES = [WagerTransactionStatus.Pending, WagerTransactionStatus.PendingReference];
export const REVERSAL_KINDS = [WagerTransactionKind.Refund, WagerTransactionKind.Rollback];
