/**
 * Erros da camada de aplicação. Cada um tem um `code` estável; a camada de
 * entrada (HTTP ou fila) traduz o código em status HTTP ou ação na mensagem.
 *
 * Erros de domínio (DomainError) continuam valendo para payload inválido.
 */
export abstract class ApplicationError extends Error {
  abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class WalletNotFoundError extends ApplicationError {
  readonly code = 'WALLET_NOT_FOUND';
  constructor(walletId: string) {
    super(`Wallet ${walletId} not found`);
  }
}

export class WagerTransactionNotFoundError extends ApplicationError {
  readonly code = 'TRANSACTION_NOT_FOUND';
  constructor(id: string) {
    super(`Wager transaction ${id} not found`);
  }
}

export class WalletAlreadyExistsError extends ApplicationError {
  readonly code = 'WALLET_ALREADY_EXISTS';
  constructor(playerId: string, currency: string) {
    super(`Player ${playerId} already has a ${currency} wallet`);
  }
}

/** Mesma Idempotency-Key (ou mesmo id externo) com payload diferente: conflito, nunca replay. */
export class IdempotencyConflictError extends ApplicationError {
  readonly code = 'IDEMPOTENCY_CONFLICT';
  constructor(
    readonly idempotencyKey: string,
    readonly existingTransactionId: string,
  ) {
    super(`Idempotency key "${idempotencyKey}" was already used with a different payload`);
  }
}

/**
 * O mesmo messageId já foi consumido com OUTRO conteúdo. Não é reentrega (o SQS
 * reentrega o mesmo corpo): é erro do produtor. A mensagem não é processada e
 * vai para a DLQ, em vez de ser descartada em silêncio como duplicata.
 */
export class InboxPayloadConflictError extends ApplicationError {
  readonly code = 'INBOX_PAYLOAD_CONFLICT';
  constructor(readonly messageId: string) {
    super(`Message ${messageId} was already consumed with a different payload`);
  }
}

/**
 * Falha temporária de infraestrutura (lock demorou, banco indisponível,
 * deadlock). Nada foi gravado; reenviar a mesma requisição é seguro.
 */
export class TransientInfrastructureError extends ApplicationError {
  readonly code = 'TRANSIENT_FAILURE';
  constructor(
    readonly reason: 'LOCK_TIMEOUT' | 'DEADLOCK' | 'DATABASE_UNAVAILABLE' | 'CONCURRENT_UPDATE',
    cause?: unknown,
  ) {
    super(`Transient infrastructure failure: ${reason}`);
    if (cause !== undefined) this.cause = cause;
  }
}

/** Violação de unicidade traduzida pela infraestrutura, com o nome da constraint. */
export class UniqueViolationError extends ApplicationError {
  readonly code = 'UNIQUE_VIOLATION';
  constructor(
    readonly constraint: string | undefined,
    cause?: unknown,
  ) {
    super(`Unique constraint violated: ${constraint ?? 'unknown'}`);
    if (cause !== undefined) this.cause = cause;
  }
}
