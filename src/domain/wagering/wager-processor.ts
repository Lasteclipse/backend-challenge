import { InvalidArgumentError } from '../shared/domain-error.ts';
import type { Money } from '../shared/money.ts';
import type { Wallet } from '../wallet/wallet.ts';
import { LedgerDirection, type WalletLedgerEntry } from '../wallet/wallet-ledger-entry.ts';
import { FailureCode } from './failure-code.ts';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from './wager-transaction.ts';

export interface ApplyWagerInput {
  transaction: WagerTransaction;
  /** A wallet já travada pelo caso de uso (SELECT … FOR UPDATE). */
  wallet: Wallet;
  /**
   * Transação apontada por `referenceExternalTransactionId`, buscada por
   * (providerId, referenceExternalTransactionId). `undefined` = não encontrada.
   */
  reference?: WagerTransaction | undefined;
  /**
   * A referência já foi revertida por um REFUND ou ROLLBACK anterior?
   * Para estornos: impede reverter duas vezes. Para WIN/LOSS: impede liquidar
   * uma aposta cancelada.
   */
  referenceAlreadyReversed?: boolean;
  at: Date;
}

export type ApplyWagerOutcome =
  | { status: WagerTransactionStatus.Processed; entry: WalletLedgerEntry | undefined; balance: Money }
  | { status: WagerTransactionStatus.Rejected; failureCode: FailureCode; balance: Money }
  | { status: WagerTransactionStatus.PendingReference; balance: Money };

/** Quais tipos cada operação pode referenciar. */
const ALLOWED_REFERENCE_KINDS: Readonly<Partial<Record<WagerTransactionKind, readonly WagerTransactionKind[]>>> = {
  [WagerTransactionKind.Win]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Loss]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Refund]: [WagerTransactionKind.Bet],
  [WagerTransactionKind.Rollback]: [
    WagerTransactionKind.Bet,
    WagerTransactionKind.Win,
    WagerTransactionKind.Refund,
  ],
};

/**
 * Aplica uma operação de aposta a uma wallet: as regras de BET, WIN, LOSS,
 * REFUND e ROLLBACK vivem aqui, num só lugar, usadas pela API e pela fila.
 *
 * Muda o status da transação e, quando é o caso, o saldo da wallet. Rejeição
 * nunca toca o saldo nem gera lançamento. A ordem das verificações é fixa:
 * dono da wallet → moeda → referência → saldo.
 */
export function applyWagerTransaction(input: ApplyWagerInput): ApplyWagerOutcome {
  const { transaction: tx, wallet, reference, at } = input;

  if (tx.isTerminal()) {
    throw new InvalidArgumentError(`transaction ${tx.id} is already ${tx.status}`);
  }
  if (tx.walletId !== wallet.id) {
    throw new InvalidArgumentError(`transaction ${tx.id} belongs to wallet ${tx.walletId}, not ${wallet.id}`);
  }

  const reject = (code: FailureCode): ApplyWagerOutcome => {
    tx.reject(code);
    return { status: WagerTransactionStatus.Rejected, failureCode: code, balance: wallet.balance };
  };

  if (tx.playerId !== wallet.playerId) return reject(FailureCode.WalletMismatch);
  if (tx.money.currency !== wallet.currency) return reject(FailureCode.CurrencyMismatch);

  if (tx.referenceExternalTransactionId !== undefined) {
    // Referência ainda não chegou (ou chegou e ainda está sendo processada): esperar.
    if (
      reference === undefined ||
      reference.status === WagerTransactionStatus.Pending ||
      reference.status === WagerTransactionStatus.PendingReference
    ) {
      if (tx.status === WagerTransactionStatus.Pending) tx.markPendingReference();
      return { status: WagerTransactionStatus.PendingReference, balance: wallet.balance };
    }
    const refusal = validateReference(tx, reference, input.referenceAlreadyReversed ?? false);
    if (refusal) return reject(refusal);
  }

  if (!tx.affectsBalance()) {
    tx.markProcessed(reference?.id, at);
    return { status: WagerTransactionStatus.Processed, entry: undefined, balance: wallet.balance };
  }

  const direction = tx.ledgerDirectionFor(reference);
  if (direction === LedgerDirection.Debit && !wallet.canDebit(tx.money)) {
    return reject(
      tx.kind === WagerTransactionKind.Bet ? FailureCode.InsufficientFunds : FailureCode.ReversalWouldOverdraw,
    );
  }
  if (direction === LedgerDirection.Credit && !wallet.canCredit(tx.money)) {
    return reject(FailureCode.BalanceLimitExceeded);
  }

  const entry =
    direction === LedgerDirection.Debit ? wallet.debit(tx.money, tx.id, at) : wallet.credit(tx.money, tx.id, at);
  tx.markProcessed(reference?.id, at);
  return { status: WagerTransactionStatus.Processed, entry, balance: wallet.balance };
}

function validateReference(
  tx: WagerTransaction,
  reference: WagerTransaction,
  alreadyReversed: boolean,
): FailureCode | undefined {
  if (reference.status !== WagerTransactionStatus.Processed) return FailureCode.ReferenceNotProcessed;

  const allowed = ALLOWED_REFERENCE_KINDS[tx.kind] ?? [];
  if (!allowed.includes(reference.kind)) return FailureCode.ReferenceKindNotAllowed;

  const sameContext =
    reference.providerId === tx.providerId &&
    reference.playerId === tx.playerId &&
    reference.walletId === tx.walletId &&
    reference.roundId === tx.roundId &&
    reference.money.currency === tx.money.currency;
  if (!sameContext) return FailureCode.ReferenceMismatch;

  if (tx.requiresReference()) {
    if (!reference.money.equals(tx.money)) return FailureCode.AmountMismatch;
    if (alreadyReversed) return FailureCode.AlreadyReversed;
  } else if (alreadyReversed) {
    // WIN/LOSS de uma aposta já estornada: a rodada foi cancelada, não há o que liquidar.
    return FailureCode.ReferenceReversed;
  }
  return undefined;
}
