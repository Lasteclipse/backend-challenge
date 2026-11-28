import { InvalidArgumentError } from './domain-error.ts';

/**
 * Tamanho máximo de identificadores vindos de fora (ids de provedor, rodada,
 * jogo, idempotency key). Evita que uma entrada gigante seja aceita, indexada
 * e repetida em logs.
 */
export const MAX_IDENTIFIER_LENGTH = 255;

/** Garante string não vazia (após trim), até `maxLength` caracteres, e devolve o valor original. */
export function requireNonEmpty(value: unknown, field: string, maxLength = MAX_IDENTIFIER_LENGTH): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidArgumentError(`${field} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw new InvalidArgumentError(`${field} must have at most ${maxLength} characters`);
  }
  return value;
}
