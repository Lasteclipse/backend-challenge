/**
 * Novas tentativas de transações em PENDING_REFERENCE.
 *
 * Backoff exponencial: 2 s, 4 s, 8 s ... (teto de 5 min entre tentativas),
 * até 8 tentativas — cerca de 8,5 minutos no total. Provedores mandam o
 * ROLLBACK/REFUND fora de ordem por segundos ou poucos minutos (corrida entre
 * filas, retry do lado deles); passado disso, a referência provavelmente não
 * existe, e a transação vira REJECTED com REFERENCE_NOT_FOUND para o provedor
 * saber que precisa agir.
 */
export interface ReferenceRetryPolicy {
  baseMs: number;
  maxDelayMs: number;
  maxAttempts: number;
}

export const DEFAULT_REFERENCE_RETRY_POLICY: ReferenceRetryPolicy = {
  baseMs: 2_000,
  maxDelayMs: 5 * 60_000,
  maxAttempts: 8,
};

/** Espera antes da tentativa número `attempt` (0 = primeira nova tentativa). */
export function referenceRetryDelayMs(policy: ReferenceRetryPolicy, attempt: number): number {
  return Math.min(policy.baseMs * 2 ** attempt, policy.maxDelayMs);
}
