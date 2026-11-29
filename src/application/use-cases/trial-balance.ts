import { InvalidCurrencyError } from '../../domain/shared/domain-error.ts';
import type { MoneyProps } from '../../domain/shared/money.ts';
import type { UnitOfWork } from '../ports/unit-of-work.ts';

export interface TrialBalanceView {
  currency: string;
  /** Saldo de cada conta: `house:funding`, `house:wagering` e `wallets` (todas as carteiras somadas). */
  accounts: Record<string, MoneyProps>;
  /** Soma de todas as postagens: tem de ser zero (nenhum dinheiro apareceu ou sumiu). */
  total: MoneyProps;
  /** Soma dos saldos materializados das carteiras: tem de ser igual à conta `wallets`. */
  storedWalletsTotal: MoneyProps;
  consistent: boolean;
}

export interface TrialBalanceObserver {
  onTrialBalanceDivergence(view: TrialBalanceView): void;
}

const CURRENCY = /^[A-Z]{3}$/;

/**
 * Balancete do livro de partidas dobradas numa moeda. Duas provas globais:
 * 1. a soma de todas as postagens é zero;
 * 2. a soma das contas de carteira é igual à soma dos saldos guardados.
 * Divergência é sinalizada (log + métrica), nunca corrigida aqui.
 */
export class TrialBalanceQuery {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly observer?: TrialBalanceObserver,
  ) {}

  async execute(currency: string | undefined): Promise<TrialBalanceView> {
    const code = currency ?? 'BRL';
    if (!CURRENCY.test(code)) throw new InvalidCurrencyError(code);
    const balance = await this.uow.run(({ ledger }) => ledger.trialBalance(code));
    const walletsAccount = balance.accounts.wallets;
    const walletsMatch = walletsAccount
      ? walletsAccount.equals(balance.storedWalletsTotal)
      : balance.storedWalletsTotal.isZero();
    const view: TrialBalanceView = {
      currency: code,
      accounts: Object.fromEntries(Object.entries(balance.accounts).map(([k, v]) => [k, v.toJSON()])),
      total: balance.total.toJSON(),
      storedWalletsTotal: balance.storedWalletsTotal.toJSON(),
      consistent: balance.total.isZero() && walletsMatch,
    };
    if (!view.consistent) this.observer?.onTrialBalanceDivergence(view);
    return view;
  }
}
