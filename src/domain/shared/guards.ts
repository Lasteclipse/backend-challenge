import { InvalidArgumentError } from './domain-error.ts';

/**
 * Tamanho máximo de identificadores vindos de fora (ids de provedor, rodada,
 * jogo, idempotency key). Evita que uma entrada gigante seja aceita, indexada
 * e repetida em logs.
 */
export const MAX_IDENTIFIER_LENGTH = 255;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Garante um UUID (ids internos: wallet, transação). Formato inválido nunca chega ao banco. */
export function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new InvalidArgumentError(`${field} must be a UUID`);
  }
  return value.toLowerCase();
}

/** Caracteres de controle (NUL, quebra de linha, ESC, DEL...): nunca fazem parte de um identificador. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * Garante string não vazia (após trim), até `maxLength` caracteres, e devolve o valor original.
 *
 * Recusa também caracteres de controle e texto Unicode malformado (surrogate
 * solto, como `\ud800`). O PostgreSQL não aceita NUL nem UTF-8 inválido em
 * `text`: sem esta checagem, a entrada chegava ao banco e virava erro 500
 * (o provedor reenviaria para sempre) ou, na fila, um falso erro transitório.
 */
export function requireNonEmpty(value: unknown, field: string, maxLength = MAX_IDENTIFIER_LENGTH): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidArgumentError(`${field} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw new InvalidArgumentError(`${field} must have at most ${maxLength} characters`);
  }
  if (CONTROL_CHARACTERS.test(value) || !value.isWellFormed()) {
    throw new InvalidArgumentError(`${field} must not contain control characters or malformed Unicode`);
  }
  return value;
}
