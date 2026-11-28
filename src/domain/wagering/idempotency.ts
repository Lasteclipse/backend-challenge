import type { WagerTransaction } from './wager-transaction.ts';

export type IdempotencyDecision =
  /** Primeira vez que esta key aparece: processar. */
  | { kind: 'new' }
  /** Mesma key e mesmo payload: devolver o resultado original. */
  | { kind: 'replay'; original: WagerTransaction }
  /** Mesma key com payload diferente: conflito, nunca replay. */
  | { kind: 'conflict'; original: WagerTransaction };

/**
 * Decide o que fazer com uma requisição a partir da transação já gravada com
 * a mesma Idempotency-Key (se houver). A busca e a unicidade ficam no banco;
 * aqui fica só a regra.
 */
export function decideIdempotency(
  existing: WagerTransaction | undefined,
  incomingPayloadHash: string,
): IdempotencyDecision {
  if (!existing) return { kind: 'new' };
  return existing.matchesPayload(incomingPayloadHash)
    ? { kind: 'replay', original: existing }
    : { kind: 'conflict', original: existing };
}
