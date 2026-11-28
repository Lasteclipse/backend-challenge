import { FailureCode } from '../../domain/wagering/failure-code.ts';
import { WagerTransactionStatus } from '../../domain/wagering/wager-transaction.ts';
import { WagerTransactionNotFoundError, WalletNotFoundError } from '../errors.ts';
import { systemClock, type Clock, type UnitOfWork } from '../ports/unit-of-work.ts';
import { settleAgainstLockedWallet, toWagerResult, type WagerResult } from './wager-settlement.ts';

/**
 * Nova tentativa de uma transação em PENDING_REFERENCE. Chamado pelo worker
 * agendado (com backoff); `giveUp` = tentativas esgotadas.
 *
 * - referência apareceu e terminou → aplica as regras normalmente;
 * - continua pendente e `giveUp` → REJECTED: REFERENCE_NOT_FOUND se a
 *   referência não existe; REFERENCE_NOT_PROCESSED se ela existe mas também
 *   ficou presa em espera (ex.: dois ROLLBACK apontando um para o outro);
 * - continua pendente → segue pendente, para a próxima tentativa.
 */
export class ResolvePendingTransactionUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock = systemClock,
  ) {}

  async execute(transactionId: string, options: { giveUp: boolean }): Promise<WagerResult> {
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
      await settleAgainstLockedWallet(repos, tx, wallet, at, { isNew: false });

      if (tx.status === WagerTransactionStatus.PendingReference && options.giveUp) {
        const reference = await repos.transactions.findByProviderExternalId(
          tx.providerId,
          tx.referenceExternalTransactionId!,
        );
        tx.reject(reference ? FailureCode.ReferenceNotProcessed : FailureCode.ReferenceNotFound);
        await repos.transactions.saveStatus(tx, at, wallet.balance);
      }
      return toWagerResult(tx, wallet.balance, false);
    });
  }
}
