import { InvalidArgumentError } from './domain-error.ts';

/** Garante string não vazia (após trim) e devolve o valor original. */
export function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new InvalidArgumentError(`${field} must be a non-empty string`);
  }
  return value;
}
