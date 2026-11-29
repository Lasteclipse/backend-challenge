/**
 * Códigos de falha estáveis e legíveis por máquina, gravados na transação
 * rejeitada ou falha. O provedor decide pelo código se corrige, reenvia ou desiste.
 */
export enum FailureCode {
  /** BET maior que o saldo. Terminal; o provedor informa o jogador. */
  InsufficientFunds = 'INSUFFICIENT_FUNDS',
  /** Reversão (ROLLBACK de crédito) deixaria o saldo negativo. Distinto de aposta sem saldo. */
  ReversalWouldOverdraw = 'REVERSAL_WOULD_OVERDRAW',
  /** Referência não apareceu dentro do limite de tentativas. */
  ReferenceNotFound = 'REFERENCE_NOT_FOUND',
  /** Referência existe, mas terminou REJECTED ou FAILED: não há o que reverter. */
  ReferenceNotProcessed = 'REFERENCE_NOT_PROCESSED',
  /** Referência de outro jogador, wallet, rodada ou moeda. */
  ReferenceMismatch = 'REFERENCE_MISMATCH',
  /** Tipo de referência não permitido (ex.: REFUND de um WIN). */
  ReferenceKindNotAllowed = 'REFERENCE_KIND_NOT_ALLOWED',
  /** Valor da reversão diferente do valor da referência. */
  AmountMismatch = 'AMOUNT_MISMATCH',
  /** A referência já foi revertida antes. */
  AlreadyReversed = 'ALREADY_REVERSED',
  /** WIN/LOSS de uma BET já estornada (REFUND/ROLLBACK): a rodada foi cancelada. */
  ReferenceReversed = 'REFERENCE_REVERSED',
  /** Moeda da operação diferente da moeda da wallet. */
  CurrencyMismatch = 'CURRENCY_MISMATCH',
  /** O playerId da operação não é o dono da wallet. */
  WalletMismatch = 'WALLET_MISMATCH',
  /** Crédito levaria o saldo além do limite armazenável (999999999999999999.99). */
  BalanceLimitExceeded = 'BALANCE_LIMIT_EXCEEDED',
  /** Erro permanente de infraestrutura (status FAILED). */
  PermanentInfrastructureError = 'PERMANENT_INFRASTRUCTURE_ERROR',
}
