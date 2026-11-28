import { FailureCode } from '../../domain/wagering/failure-code.ts';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction.ts';
import { WagerTransactionNotFoundError, WalletNotFoundError } from '../errors.ts';
import { systemClock, type Clock, type UnitOfWork } from '../ports/unit-of-work.ts';
import {
  DEFAULT_REFERENCE_RETRY_POLICY,
  referenceRetryDelayMs,
  type ReferenceRetryPolicy,
} from '../reference-retry-policy.ts';
import {
  recordStatusEvents,
  settleAgainstLockedWallet,
  toWagerResult,
  type WagerResult,
} from './wager-settlement.ts';

/**
 * Nova tentativa de uma transação em PENDING_REFERENCE. Chamado pelo worker
 * agendado; `attemptsSoFar` = tentativas já feitas antes desta.
 *
 * - referência apareceu e terminou → aplica as regras normalmente;
 * - continua pendente e era a última tentativa → REJECTED: REFERENCE_NOT_FOUND
 *   se a referência não existe; REFERENCE_NOT_PROCESSED se ela existe mas
 *   também ficou presa (ex.: dois ROLLBACK apontando um para o outro);
 * - continua pendente → agenda a próxima tentativa com backoff.
 */
export class ResolvePendingTransactionUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock = systemClock,
    private readonly policy: ReferenceRetryPolicy = DEFAULT_REFERENCE_RETRY_POLICY,
  ) {}

  async execute(transactionId: string, options: { giveUp?: boolean; attemptsSoFar?: number } = {}): Promise<WagerResult> {
    const attempt = (options.attemptsSoFar ?? 0) + 1;
    const giveUp = options.giveUp ?? attempt >= this.policy.maxAttempts;

    return this.uow.run(async (repos) => {
      const snapshot = await repos.transactions.findById(transactionId);
      if (!snapshot) throw new WagerTransactionNotFoundError(transactionId);

      const wallet = await repos.wallets.findById(snapshot.walletId, { forUpdate: true });
      if (!wallet) throw new WalletNotFoundError(snapshot.walletId);

      // Relê depois do lock: outra instância pode ter resolvido no meio tempo.
      const tx = await repos.transactions.findById(transactionId);
      if (!tx) throw new WagerTransactionNotFoundError(transactionId);
      if (tx.status !== WagerTransactionStatus.PendingReference) {
        const observed = await repos.transactions.observedBalance(tx.id);
        return toWagerResult(tx, observed ?? wallet.balance, true);
      }

      const at = this.clock();
      const ctx = { correlationId: tx.id, causationId: `reference-retry:${attempt}`, referenceRetryPolicy: this.policy };
      await settleAgainstLockedWallet(repos, tx, wallet, at, { isNew: false }, ctx);

      if (tx.status === WagerTransactionStatus.PendingReference) {
        if (giveUp) {
          const reference = await repos.transactions.findByProviderExternalId(
            tx.providerId,
            tx.referenceExternalTransactionId!,
          );
          tx.reject(reference ? FailureCode.ReferenceNotProcessed : FailureCode.ReferenceNotFound);
          await repos.transactions.saveStatus(tx, at, wallet.balance);
          await recordStatusEvents(repos, tx, wallet, undefined, wallet.balance, ctx, at);
        } else {
          const next = new Date(at.getTime() + referenceRetryDelayMs(this.policy, attempt));
          await repos.transactions.scheduleReferenceRetry(tx.id, attempt, next);
        }
      }
      return toWagerResult(tx, wallet.balance, false);
    });
  }
}
