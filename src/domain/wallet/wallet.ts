import { Money } from '../shared/money.ts';
import {
  BalanceLimitExceededError,
  CurrencyMismatchError,
  InsufficientFundsError,
  InvalidArgumentError,
} from '../shared/domain-error.ts';
import { requireNonEmpty } from '../shared/guards.ts';
import { LedgerDirection, WalletLedgerEntry } from './wallet-ledger-entry.ts';

export interface OpenWalletProps {
  id: string;
  playerId: string;
  initialBalance: Money;
  /** Obrigatório quando o saldo inicial é positivo: id da transação interna OPENING. */
  openingTransactionId?: string;
  at: Date;
}

export interface OpenedWallet {
  wallet: Wallet;
  /** Lançamento CREDIT do saldo inicial; ausente quando o saldo inicial é zero. */
  openingEntry: WalletLedgerEntry | undefined;
}

export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Aggregate root da carteira.
 *
 * O saldo só muda por `debit` e `credit`, e cada um devolve o lançamento de
 * ledger correspondente: não existe caminho que altere o saldo sem gerar o
 * lançamento. `version` começa em 1 e sobe somente quando o saldo muda.
 */
export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  /**
   * Abre a carteira com o saldo inicial já aplicado e `version = 1`.
   * Saldo inicial positivo gera o lançamento CREDIT de abertura (0 → saldo).
   */
  static open(props: OpenWalletProps): OpenedWallet {
    requireNonEmpty(props.id, 'id');
    requireNonEmpty(props.playerId, 'playerId');
    if (props.initialBalance.isNegative()) {
      throw new InvalidArgumentError('initial balance cannot be negative');
    }

    const wallet = new Wallet(
      props.id,
      props.playerId,
      props.initialBalance.currency,
      props.initialBalance,
      1,
      props.at,
      props.at,
    );

    if (props.initialBalance.isZero()) {
      return { wallet, openingEntry: undefined };
    }
    const openingTransactionId = requireNonEmpty(props.openingTransactionId, 'openingTransactionId');
    const openingEntry = WalletLedgerEntry.create({
      walletId: wallet.id,
      transactionId: openingTransactionId,
      walletVersion: 1,
      direction: LedgerDirection.Credit,
      money: props.initialBalance,
      balanceBefore: Money.zero(wallet.currency),
      balanceAfter: props.initialBalance,
      at: props.at,
    });
    return { wallet, openingEntry };
  }

  /** Reconstrução a partir da persistência: não revalida transições. */
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  /** Há saldo suficiente para debitar este valor? */
  canDebit(money: Money): boolean {
    this.assertSameCurrency(money);
    return !this._balance.isLessThan(money);
  }

  /** Debita e devolve o lançamento DEBIT. Lança InsufficientFundsError se faltar saldo. */
  debit(money: Money, transactionId: string, at: Date): WalletLedgerEntry {
    this.assertMovementAmount(money);
    if (!this.canDebit(money)) {
      throw new InsufficientFundsError(this._balance.toString(), money.toString());
    }
    return this.apply(LedgerDirection.Debit, money, transactionId, at);
  }

  /** O crédito cabe no limite de armazenamento do saldo? */
  canCredit(money: Money): boolean {
    this.assertSameCurrency(money);
    return !this._balance.add(money).exceedsStorageLimit();
  }

  /** Credita e devolve o lançamento CREDIT. Lança BalanceLimitExceededError se o saldo estourar o limite. */
  credit(money: Money, transactionId: string, at: Date): WalletLedgerEntry {
    this.assertMovementAmount(money);
    if (!this.canCredit(money)) {
      throw new BalanceLimitExceededError(this._balance.toString(), money.toString());
    }
    return this.apply(LedgerDirection.Credit, money, transactionId, at);
  }

  private apply(direction: LedgerDirection, money: Money, transactionId: string, at: Date): WalletLedgerEntry {
    const before = this._balance;
    const after = direction === LedgerDirection.Credit ? before.add(money) : before.subtract(money);
    // O lançamento valida a aritmética; só depois o estado da wallet muda.
    const entry = WalletLedgerEntry.create({
      walletId: this.id,
      transactionId,
      walletVersion: this._version + 1,
      direction,
      money,
      balanceBefore: before,
      balanceAfter: after,
      at,
    });
    this._balance = after;
    this._version += 1;
    this._updatedAt = at;
    return entry;
  }

  private assertMovementAmount(money: Money): void {
    this.assertSameCurrency(money);
    if (!money.isPositive()) {
      throw new InvalidArgumentError(`movement amount must be positive, got ${money.toString()}`);
    }
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, money.currency);
    }
  }
}
