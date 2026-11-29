import { InvalidLedgerEntryError } from '../shared/domain-error.ts';
import { newId } from '../shared/id.ts';
import type { Money } from '../shared/money.ts';
import { WagerTransactionKind } from '../wagering/wager-transaction.ts';
import { LedgerDirection, type WalletLedgerEntry } from '../wallet/wallet-ledger-entry.ts';

/**
 * Contas do livro de partidas dobradas.
 *
 * - `wallet:<id>`: a carteira do jogador (o mesmo saldo do ledger da wallet);
 * - `house:funding`: de onde sai o saldo de abertura (depósito inicial);
 * - `house:wagering`: a contraparte das apostas: recebe as BETs, paga WIN,
 *   REFUND e ROLLBACK de débito.
 *
 * Toda movimentação tem duas pernas de sinais opostos. A soma de TODAS as
 * postagens de uma moeda é sempre zero: nenhum dinheiro aparece ou some.
 */
export const HouseAccount = {
  Funding: 'house:funding',
  Wagering: 'house:wagering',
} as const;
export type HouseAccount = (typeof HouseAccount)[keyof typeof HouseAccount];

export function walletAccount(walletId: string): string {
  return `wallet:${walletId}`;
}

/** Contraparte da carteira para cada tipo de operação. */
export function counterAccountFor(kind: WagerTransactionKind): HouseAccount {
  return kind === WagerTransactionKind.Opening ? HouseAccount.Funding : HouseAccount.Wagering;
}

/** Uma perna: valor com sinal (positivo = entra na conta, negativo = sai). */
export interface JournalPosting {
  readonly account: string;
  readonly amount: Money;
}

export interface JournalEntryState {
  id: string;
  ledgerEntryId: string;
  transactionId: string;
  postings: readonly [JournalPosting, JournalPosting];
  createdAt: Date;
}

/**
 * Lançamento de partidas dobradas: exatamente duas pernas, mesma moeda, soma
 * zero. Derivado do lançamento da wallet (que continua sendo o extrato do
 * jogador): a perna da carteira repete o movimento dela, e a da casa é o
 * espelho. Imutável como o lançamento da wallet.
 */
export class JournalEntry {
  private constructor(
    public readonly id: string,
    public readonly ledgerEntryId: string,
    public readonly transactionId: string,
    public readonly postings: readonly [JournalPosting, JournalPosting],
    public readonly createdAt: Date,
  ) {}

  /** Partidas dobradas de uma movimentação de carteira contra a conta da casa. */
  static forWalletMovement(entry: WalletLedgerEntry, counterAccount: HouseAccount, id = newId()): JournalEntry {
    const walletLeg = entry.direction === LedgerDirection.Credit ? entry.money : entry.money.negate();
    return JournalEntry.build({
      id,
      ledgerEntryId: entry.id,
      transactionId: entry.transactionId,
      postings: [
        { account: walletAccount(entry.walletId), amount: walletLeg },
        { account: counterAccount, amount: walletLeg.negate() },
      ],
      createdAt: entry.createdAt,
    });
  }

  /** Reconstrução a partir da persistência; a aritmética continua conferida. */
  static rehydrate(state: JournalEntryState): JournalEntry {
    return JournalEntry.build(state);
  }

  private static build(state: JournalEntryState): JournalEntry {
    const [a, b] = state.postings;
    if (a.account === b.account) throw new InvalidLedgerEntryError('journal legs must use different accounts');
    if (a.amount.currency !== b.amount.currency) throw new InvalidLedgerEntryError('journal legs must share the currency');
    if (a.amount.isZero() || b.amount.isZero()) throw new InvalidLedgerEntryError('journal legs must be non-zero');
    const entry = new JournalEntry(state.id, state.ledgerEntryId, state.transactionId, [a, b], state.createdAt);
    if (!entry.isBalanced()) {
      throw new InvalidLedgerEntryError(`journal entry does not balance: ${a.amount.toString()} + ${b.amount.toString()}`);
    }
    return entry;
  }

  /** Soma das pernas = 0. Verificada na factory. */
  isBalanced(): boolean {
    return this.postings[0].amount.add(this.postings[1].amount).isZero();
  }

  get currency(): string {
    return this.postings[0].amount.currency;
  }
}

/** Saldo de cada conta numa moeda (balancete) e a soma de tudo, que tem de ser zero. */
export interface TrialBalance {
  currency: string;
  accounts: Readonly<Record<string, Money>>;
  total: Money;
}

export function isTrialBalanced(balance: TrialBalance): boolean {
  return balance.total.isZero();
}

