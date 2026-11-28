import { Money } from '../shared/money.ts';
import { InvalidLedgerEntryError } from '../shared/domain-error.ts';
import { requireNonEmpty } from '../shared/guards.ts';
import { newId } from '../shared/id.ts';

export enum LedgerDirection {
  Debit = 'DEBIT',
  Credit = 'CREDIT',
}

export function invertDirection(direction: LedgerDirection): LedgerDirection {
  return direction === LedgerDirection.Debit ? LedgerDirection.Credit : LedgerDirection.Debit;
}

export interface CreateLedgerEntryProps {
  id?: string;
  walletId: string;
  transactionId: string;
  /** Versão da wallet produzida por este lançamento (abertura = 1). */
  walletVersion: number;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  at: Date;
}

export interface LedgerEntryState {
  id: string;
  walletId: string;
  transactionId: string;
  walletVersion: number;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  createdAt: Date;
}

/**
 * Lançamento imutável do ledger. Todos os campos são `readonly` e não existe
 * nenhum método que mude estado: a imutabilidade é estrutural.
 */
export class WalletLedgerEntry {
  private constructor(
    public readonly id: string,
    public readonly walletId: string,
    public readonly transactionId: string,
    /** Liga o lançamento à mudança de saldo que ele registra: um por versão. */
    public readonly walletVersion: number,
    public readonly direction: LedgerDirection,
    public readonly money: Money,
    public readonly balanceBefore: Money,
    public readonly balanceAfter: Money,
    public readonly createdAt: Date,
  ) {}

  /**
   * Valida o lançamento antes de criá-lo:
   * - valor estritamente positivo (a direção carrega o sinal);
   * - mesma moeda em valor, saldo antes e saldo depois;
   * - saldos antes e depois não negativos;
   * - aritmética: antes + valor = depois (CREDIT) ou antes − valor = depois (DEBIT).
   */
  static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    requireNonEmpty(props.walletId, 'walletId');
    requireNonEmpty(props.transactionId, 'transactionId');
    if (!Number.isInteger(props.walletVersion) || props.walletVersion < 1) {
      throw new InvalidLedgerEntryError(`walletVersion must be an integer >= 1, got ${props.walletVersion}`);
    }
    if (props.direction !== LedgerDirection.Debit && props.direction !== LedgerDirection.Credit) {
      throw new InvalidLedgerEntryError(`unknown direction "${String(props.direction)}"`);
    }
    if (!props.money.isPositive()) {
      throw new InvalidLedgerEntryError(`entry amount must be positive, got ${props.money.toString()}`);
    }
    const currency = props.money.currency;
    if (props.balanceBefore.currency !== currency || props.balanceAfter.currency !== currency) {
      throw new InvalidLedgerEntryError('entry amount and balances must share the same currency');
    }
    if (props.balanceBefore.isNegative() || props.balanceAfter.isNegative()) {
      throw new InvalidLedgerEntryError('ledger balances cannot be negative');
    }
    if (props.balanceAfter.exceedsStorageLimit()) {
      throw new InvalidLedgerEntryError('ledger balance exceeds the storage limit');
    }
    if (!expectedAfter(props.direction, props.balanceBefore, props.money).equals(props.balanceAfter)) {
      throw new InvalidLedgerEntryError(
        `unbalanced entry: ${props.balanceBefore.toString()} ${props.direction} ${props.money.toString()} != ${props.balanceAfter.toString()}`,
      );
    }
    return new WalletLedgerEntry(
      props.id ?? newId(props.at.getTime()),
      props.walletId,
      props.transactionId,
      props.walletVersion,
      props.direction,
      props.money,
      props.balanceBefore,
      props.balanceAfter,
      props.at,
    );
  }

  /** Reconstrução a partir do banco: não revalida (o schema já garante a aritmética). */
  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(
      state.id,
      state.walletId,
      state.transactionId,
      state.walletVersion,
      state.direction,
      state.money,
      state.balanceBefore,
      state.balanceAfter,
      state.createdAt,
    );
  }

  /** balanceBefore ± money === balanceAfter. */
  isBalanced(): boolean {
    return expectedAfter(this.direction, this.balanceBefore, this.money).equals(this.balanceAfter);
  }

  /** Efeito do lançamento no saldo: positivo para CREDIT, negativo para DEBIT. */
  signedAmount(): Money {
    return this.direction === LedgerDirection.Credit ? this.money : this.money.negate();
  }
}

function expectedAfter(direction: LedgerDirection, before: Money, amount: Money): Money {
  return direction === LedgerDirection.Credit ? before.add(amount) : before.subtract(amount);
}
