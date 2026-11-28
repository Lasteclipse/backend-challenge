import type { Money } from '../../domain/shared/money.ts';
import type { Wallet } from '../../domain/wallet/wallet.ts';
import type { FailureCode } from '../../domain/wagering/failure-code.ts';
import { applyWagerTransaction } from '../../domain/wagering/wager-processor.ts';
import { WagerTransactionStatus, type WagerTransaction } from '../../domain/wagering/wager-transaction.ts';
import type { MoneyProps } from '../../domain/shared/money.ts';
import type { TransactionalRepositories } from '../ports/unit-of-work.ts';

/** Resultado devolvido ao provedor. Status e código como texto: é o contrato externo. */
export interface WagerResult {
  transactionId: string;
  status: `${WagerTransactionStatus}`;
  balance: MoneyProps;
  failureCode?: `${FailureCode}`;
  idempotentReplay: boolean;
}

export function toWagerResult(tx: WagerTransaction, balance: Money, idempotentReplay: boolean): WagerResult {
  return {
    transactionId: tx.id,
    status: tx.status,
    balance: balance.toJSON(),
    ...(tx.failureCode ? { failureCode: tx.failureCode } : {}),
    idempotentReplay,
  };
}

/**
 * Decide uma transação contra a wallet JÁ TRAVADA e grava o resultado:
 * status (+ saldo observado), saldo da wallet e lançamento — tudo na transação
 * SQL corrente. Usado para transações novas e para pendentes sendo resolvidas.
 *
 * Depois de decidir, resolve na mesma transação as operações da mesma wallet
 * que estavam esperando por esta como referência (ROLLBACK que chegou antes da BET).
 */
export async function settleAgainstLockedWallet(
  repos: TransactionalRepositories,
  tx: WagerTransaction,
  wallet: Wallet,
  at: Date,
  mode: { isNew: boolean },
): Promise<Money> {
  const reference = tx.referenceExternalTransactionId
    ? await repos.transactions.findByProviderExternalId(tx.providerId, tx.referenceExternalTransactionId)
    : undefined;
  const referenceAlreadyReversed =
    reference && tx.requiresReference() ? await repos.transactions.isReversed(reference.id) : false;

  const previousStatus = tx.status;
  const versionBefore = wallet.version;
  const outcome = applyWagerTransaction({ transaction: tx, wallet, reference, referenceAlreadyReversed, at });

  if (mode.isNew) {
    await repos.transactions.insert(tx, at, outcome.balance);
  } else if (tx.status !== previousStatus) {
    await repos.transactions.saveStatus(tx, at, outcome.balance);
  }
  if (outcome.status === WagerTransactionStatus.Processed && outcome.entry) {
    await repos.wallets.saveBalance(wallet, versionBefore);
    await repos.ledger.insert(outcome.entry);
  }

  if (tx.isTerminal()) await settleDependents(repos, tx, wallet, at);
  return outcome.balance;
}

async function settleDependents(
  repos: TransactionalRepositories,
  settled: WagerTransaction,
  wallet: Wallet,
  at: Date,
): Promise<void> {
  const waiting = await repos.transactions.findPendingReferencing(settled.providerId, settled.externalTransactionId);
  for (const dependent of waiting) {
    // Só a wallet travada aqui. Pendentes de outra wallet ficam para o worker,
    // que trava a wallet certa (e o domínio os rejeitará por REFERENCE_MISMATCH).
    if (dependent.walletId !== wallet.id) continue;
    await settleAgainstLockedWallet(repos, dependent, wallet, at, { isNew: false });
  }
}
