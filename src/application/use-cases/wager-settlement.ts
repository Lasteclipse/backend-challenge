import { counterAccountFor } from '../../domain/ledger/journal-entry.ts';
import type { Money, MoneyProps } from '../../domain/shared/money.ts';
import type { Wallet } from '../../domain/wallet/wallet.ts';
import type { FailureCode } from '../../domain/wagering/failure-code.ts';
import { applyWagerTransaction } from '../../domain/wagering/wager-processor.ts';
import { WagerTransactionStatus, type WagerTransaction } from '../../domain/wagering/wager-transaction.ts';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry.ts';
import type { EventContext } from '../../domain/messaging/integration-event.ts';
import { OutboxMessage } from '../../domain/messaging/outbox-message.ts';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../../domain/messaging/wagering-events.ts';
import type { TransactionalRepositories } from '../ports/unit-of-work.ts';
import {
  DEFAULT_REFERENCE_RETRY_POLICY,
  referenceRetryDelayMs,
  type ReferenceRetryPolicy,
} from '../reference-retry-policy.ts';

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

/** Correlação dos eventos: de onde veio a operação (requisição HTTP, mensagem da fila). */
export interface SettlementContext {
  correlationId: string;
  causationId?: string | undefined;
  referenceRetryPolicy?: ReferenceRetryPolicy;
}

/**
 * Grava, na transação SQL corrente, os eventos de integração correspondentes à
 * mudança de status — junto com a própria mudança. Ou tudo é confirmado no
 * COMMIT, ou nada é: nunca existe evento de algo que não aconteceu, nem
 * mudança sem evento.
 */
export async function recordStatusEvents(
  repos: TransactionalRepositories,
  tx: WagerTransaction,
  wallet: Wallet,
  entry: WalletLedgerEntry | undefined,
  balance: Money,
  ctx: SettlementContext,
  at: Date,
): Promise<void> {
  const eventCtx: EventContext = { correlationId: ctx.correlationId, causationId: ctx.causationId, occurredAt: at };
  const balanceProps = balance.toJSON();
  switch (tx.status) {
    case WagerTransactionStatus.Processed:
      await repos.outbox.add(OutboxMessage.enqueue(WagerTransactionProcessed.from(tx, balanceProps, eventCtx)));
      if (entry) await repos.outbox.add(OutboxMessage.enqueue(WalletBalanceChanged.from(wallet, entry, eventCtx)));
      return;
    case WagerTransactionStatus.Rejected:
      await repos.outbox.add(OutboxMessage.enqueue(WagerTransactionRejected.from(tx, balanceProps, eventCtx)));
      return;
    case WagerTransactionStatus.PendingReference:
      await repos.outbox.add(OutboxMessage.enqueue(WagerTransactionPendingReference.from(tx, balanceProps, eventCtx)));
      return;
    default:
      return;
  }
}

/**
 * Decide uma transação contra a wallet JÁ TRAVADA e grava o resultado:
 * status (+ saldo observado), saldo da wallet, lançamento e eventos — tudo na
 * transação SQL corrente. Usado para transações novas e para pendentes.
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
  ctx: SettlementContext,
): Promise<Money> {
  const reference = tx.referenceExternalTransactionId
    ? await repos.transactions.findByProviderExternalId(tx.providerId, tx.referenceExternalTransactionId)
    : undefined;
  // Vale para estornos (não reverter duas vezes) e para WIN/LOSS (não liquidar rodada cancelada).
  const referenceAlreadyReversed = reference ? await repos.transactions.isReversed(reference.id) : false;

  const previousStatus = tx.status;
  const versionBefore = wallet.version;
  const outcome = applyWagerTransaction({ transaction: tx, wallet, reference, referenceAlreadyReversed, at });
  const statusChanged = mode.isNew || tx.status !== previousStatus;

  if (mode.isNew) {
    await repos.transactions.insert(tx, at, outcome.balance);
  } else if (statusChanged) {
    await repos.transactions.saveStatus(tx, at, outcome.balance);
  }
  const entry = outcome.status === WagerTransactionStatus.Processed ? outcome.entry : undefined;
  if (entry) {
    await repos.wallets.saveBalance(wallet, versionBefore);
    await repos.ledger.insert(entry, counterAccountFor(tx.kind));
  }
  if (statusChanged) {
    await recordStatusEvents(repos, tx, wallet, entry, outcome.balance, ctx, at);
    if (tx.status === WagerTransactionStatus.PendingReference) {
      const policy = ctx.referenceRetryPolicy ?? DEFAULT_REFERENCE_RETRY_POLICY;
      await repos.transactions.scheduleReferenceRetry(tx.id, 0, new Date(at.getTime() + referenceRetryDelayMs(policy, 0)));
    }
  }

  if (tx.isTerminal()) await settleDependents(repos, tx, wallet, at, ctx);
  return outcome.balance;
}

async function settleDependents(
  repos: TransactionalRepositories,
  settled: WagerTransaction,
  wallet: Wallet,
  at: Date,
  ctx: SettlementContext,
): Promise<void> {
  const waiting = await repos.transactions.findPendingReferencing(settled.providerId, settled.externalTransactionId);
  for (const dependent of waiting) {
    // Só a wallet travada aqui. Pendentes de outra wallet ficam para o worker,
    // que trava a wallet certa (e o domínio os rejeitará por REFERENCE_MISMATCH).
    if (dependent.walletId !== wallet.id) continue;
    await settleAgainstLockedWallet(repos, dependent, wallet, at, { isNew: false }, ctx);
  }
}
