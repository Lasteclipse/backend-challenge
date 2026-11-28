/**
 * Base de todos os erros de domínio. O `code` é estável e legível por máquina;
 * as camadas de fora traduzem o código em resposta HTTP ou ação na fila.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Valor monetário inválido no contrato de entrada (formato, escala, sinal, tamanho). */
export class InvalidMoneyError extends DomainError {
  readonly code = 'INVALID_MONEY';

  constructor(reason: string) {
    super(`Invalid money: ${reason}`);
  }
}

/** Código de moeda fora do formato ISO-4217 (três letras maiúsculas). */
export class InvalidCurrencyError extends DomainError {
  readonly code = 'INVALID_CURRENCY';

  constructor(currency: string) {
    super(`Invalid currency code: "${currency}"`);
  }
}

/** Débito maior que o saldo disponível. */
export class InsufficientFundsError extends DomainError {
  readonly code = 'INSUFFICIENT_FUNDS';

  constructor(balance: string, requested: string) {
    super(`Insufficient funds: balance ${balance}, requested ${requested}`);
  }
}

/** Crédito levaria o saldo além do que o armazenamento comporta. */
export class BalanceLimitExceededError extends DomainError {
  readonly code = 'BALANCE_LIMIT_EXCEEDED';

  constructor(balance: string, requested: string) {
    super(`Balance limit exceeded: balance ${balance}, credit ${requested}`);
  }
}

/** Dados inválidos ao criar uma entidade do domínio (contrato quebrado). */
export class InvalidArgumentError extends DomainError {
  readonly code = 'INVALID_ARGUMENT';

  constructor(message: string) {
    super(message);
  }
}

/** Lançamento de ledger cuja aritmética ou moeda não fecha. */
export class InvalidLedgerEntryError extends DomainError {
  readonly code = 'INVALID_LEDGER_ENTRY';

  constructor(message: string) {
    super(message);
  }
}

/**
 * Tentativa de transição de status inválida (ex.: sair de um estado terminal).
 * É erro de programação, não caminho de negócio: nunca vira resposta ao provedor.
 */
export class InvalidTransactionStateError extends DomainError {
  readonly code = 'INVALID_TRANSACTION_STATE';

  constructor(from: string, to: string) {
    super(`Invalid transaction state transition: ${from} -> ${to}`);
  }
}

/** Operação entre valores de moedas diferentes. */
export class CurrencyMismatchError extends DomainError {
  readonly code = 'CURRENCY_MISMATCH';

  constructor(
    readonly expected: string,
    readonly received: string,
  ) {
    super(`Currency mismatch: expected ${expected}, received ${received}`);
  }
}
