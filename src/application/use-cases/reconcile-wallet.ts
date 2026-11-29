import type { MoneyProps } from '../../domain/shared/money.ts';
import { requireUuid } from '../../domain/shared/guards.ts';
import { WalletNotFoundError } from '../errors.ts';
import type { UnitOfWork } from '../ports/unit-of-work.ts';

export interface ReconciliationReport {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
  /** Partidas dobradas: saldo da conta `wallet:<id>` no livro, que tem de ser igual ao saldo guardado. */
  doubleEntry: { walletAccountBalance: MoneyProps; consistent: boolean };
}

/** Quem é avisado quando uma divergência aparece (log estruturado + métrica). */
export interface ReconciliationObserver {
  onDivergence(report: ReconciliationReport): void;
}

/**
 * Compara o saldo materializado da wallet com o saldo reconstruído pelo
 * ledger. Divergência NÃO é corrigida aqui: é registrada, contada e devolvida
 * na resposta, para alguém investigar.
 *
 * A leitura trava a wallet (FOR UPDATE) para que saldo e ledger sejam lidos
 * no mesmo ponto, sem um lançamento entrando no meio.
 */
export class ReconcileWalletUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly observer: ReconciliationObserver,
  ) {}

  async execute(walletId: string): Promise<ReconciliationReport> {
    const id = requireUuid(walletId, 'walletId');
    const report = await this.uow.run(async ({ wallets, ledger }) => {
      const wallet = await wallets.findById(id, { forUpdate: true });
      if (!wallet) throw new WalletNotFoundError(id);
      const rebuilt = await ledger.reconstructBalance(id, wallet.currency);
      const journal = await ledger.journalWalletBalance(id, wallet.currency);
      const difference = wallet.balance.subtract(rebuilt.balance);
      const journalConsistent = journal.equals(wallet.balance);
      return {
        walletId: id,
        storedBalance: wallet.balance.toJSON(),
        calculatedBalance: rebuilt.balance.toJSON(),
        difference: difference.toJSON(),
        consistent: difference.isZero() && journalConsistent,
        checkedEntries: rebuilt.entries,
        doubleEntry: { walletAccountBalance: journal.toJSON(), consistent: journalConsistent },
      };
    });
    if (!report.consistent) this.observer.onDivergence(report);
    return report;
  }
}
