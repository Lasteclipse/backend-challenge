import { CurrencyMismatchError, InvalidCurrencyError, InvalidMoneyError } from './domain-error.ts';

/** Formato de contrato: string decimal com escala fixa de 2 casas. */
export interface MoneyProps {
  amount: string;
  currency: string;
}

/** Casas decimais fixas de todo valor monetário do sistema. */
export const MONEY_SCALE = 2;

/**
 * Dígitos inteiros máximos. Acompanha a coluna `numeric(20,2)` do banco
 * (20 dígitos no total, 2 depois da vírgula), para nenhum valor aceito aqui
 * estourar a coluna.
 */
export const MONEY_MAX_INTEGER_DIGITS = 18;

const AMOUNT_PATTERN = new RegExp(`^(0|[1-9]\\d{0,${MONEY_MAX_INTEGER_DIGITS - 1}})\\.\\d{${MONEY_SCALE}}$`);
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const MINOR_PER_UNIT = 10n ** BigInt(MONEY_SCALE);
/** Maior valor representável: 999999999999999999.99 (cabe em numeric(20,2)). */
const MAX_ABS_MINOR = 10n ** BigInt(MONEY_MAX_INTEGER_DIGITS + MONEY_SCALE) - 1n;

/**
 * Valor monetário imutável.
 *
 * Internamente guarda **unidades menores** (centavos) em `bigint`: com escala
 * fixa de 2 casas, isso é aritmética inteira exata, sem `number`, sem ponto
 * flutuante e sem dependência de biblioteca decimal. Nenhuma operação
 * arredonda: entradas com mais de 2 casas são rejeitadas, não ajustadas.
 */
export class Money {
  private constructor(
    private readonly minor: bigint,
    public readonly currency: string,
  ) {}

  /**
   * Cria a partir do contrato de entrada. Aceita apenas valores não negativos
   * com exatamente 2 casas decimais (ex.: "25.00", "0.50").
   *
   * Rejeita: string vazia, NaN, Infinity, notação científica, sinal, separador
   * de milhar, vírgula decimal, zeros à esquerda, menos ou mais de 2 casas.
   */
  static from(props: MoneyProps): Money {
    const currency = Money.parseCurrency(props.currency);
    if (typeof props.amount !== 'string') {
      throw new InvalidMoneyError('amount must be a decimal string');
    }
    if (!AMOUNT_PATTERN.test(props.amount)) {
      throw new InvalidMoneyError(
        `amount "${props.amount}" must be a non-negative decimal with exactly ${MONEY_SCALE} decimal places`,
      );
    }
    const [integerPart, fractionPart] = props.amount.split('.') as [string, string];
    return new Money(BigInt(integerPart) * MINOR_PER_UNIT + BigInt(fractionPart), currency);
  }

  /**
   * Total agregado (soma de muitas contas, como no balancete), com sinal e sem
   * o limite de dígitos de uma conta individual: a casa pode somar mais que o
   * maior saldo que uma carteira comporta. Continua exato e com 2 casas fixas.
   * NÃO serve para entrada de contrato: lá vale `from`.
   */
  static fromAggregate(amount: string, currency: string): Money {
    const code = Money.parseCurrency(currency);
    if (typeof amount !== 'string' || !/^-?(0|[1-9]\d*)\.\d{2}$/.test(amount)) {
      throw new InvalidMoneyError(`aggregate amount "${String(amount)}" must be a signed decimal with 2 places`);
    }
    const negative = amount.startsWith('-');
    const [integerPart, fractionPart] = (negative ? amount.slice(1) : amount).split('.') as [string, string];
    const minor = BigInt(integerPart) * MINOR_PER_UNIT + BigInt(fractionPart);
    return new Money(negative ? -minor : minor, code);
  }

  static zero(currency: string): Money {
    return new Money(0n, Money.parseCurrency(currency));
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minor + other.minor, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minor - other.minor, this.currency);
  }

  negate(): Money {
    return new Money(-this.minor, this.currency);
  }

  isZero(): boolean {
    return this.minor === 0n;
  }

  isPositive(): boolean {
    return this.minor > 0n;
  }

  isNegative(): boolean {
    return this.minor < 0n;
  }

  /**
   * O valor passou do que o armazenamento comporta (numeric(20,2))? Somas
   * podem passar; quem grava (Wallet, ledger) precisa recusar antes do banco.
   */
  exceedsStorageLimit(): boolean {
    return (this.minor < 0n ? -this.minor : this.minor) > MAX_ABS_MINOR;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minor < other.minor;
  }

  /** Igualdade de valor e moeda. Moedas diferentes são simplesmente diferentes, não erro. */
  equals(other: Money): boolean {
    return this.currency === other.currency && this.minor === other.minor;
  }

  /** Serializa sempre com 2 casas; valores internos negativos saem com "-". */
  toJSON(): MoneyProps {
    return { amount: this.formatAmount(), currency: this.currency };
  }

  toString(): string {
    return `${this.formatAmount()} ${this.currency}`;
  }

  private formatAmount(): string {
    const negative = this.minor < 0n;
    const abs = negative ? -this.minor : this.minor;
    const integerPart = abs / MINOR_PER_UNIT;
    const fractionPart = (abs % MINOR_PER_UNIT).toString().padStart(MONEY_SCALE, '0');
    return `${negative ? '-' : ''}${integerPart}.${fractionPart}`;
  }

  private assertSameCurrency(other: Money): void {
    if (other.currency !== this.currency) {
      throw new CurrencyMismatchError(this.currency, other.currency);
    }
  }

  private static parseCurrency(currency: unknown): string {
    if (typeof currency !== 'string' || !CURRENCY_PATTERN.test(currency)) {
      throw new InvalidCurrencyError(String(currency));
    }
    return currency;
  }
}
