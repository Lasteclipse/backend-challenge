import { InvalidArgumentError } from '../../domain/shared/domain-error.ts';
import type { MoneyProps } from '../../domain/shared/money.ts';
import type { ProcessWagerCommand } from '../../application/use-cases/process-wager-transaction.ts';
import type { CreateWalletCommand } from '../../application/use-cases/create-wallet.ts';

/**
 * Leitura do corpo das requisições. Confere só a FORMA (tipos e presença);
 * as regras de valor (formato do dinheiro, tamanho, UUID) ficam no domínio e
 * nos casos de uso, que valem também para a fila.
 */

function asObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidArgumentError(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function str(obj: Record<string, unknown>, field: string): string {
  const value = obj[field];
  if (typeof value !== 'string') throw new InvalidArgumentError(`${field} must be a string`);
  return value;
}

function optionalStr(obj: Record<string, unknown>, field: string): string | undefined {
  const value = obj[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new InvalidArgumentError(`${field} must be a string`);
  return value;
}

function money(value: unknown, field: string): MoneyProps {
  const obj = asObject(value, field);
  // amount como number ("amount": 25) é recusado aqui mesmo: dinheiro só como string decimal.
  return { amount: str(obj, 'amount'), currency: str(obj, 'currency') };
}

export function parseCreateWalletBody(body: unknown): CreateWalletCommand {
  const obj = asObject(body, 'body');
  return { playerId: str(obj, 'playerId'), initialBalance: money(obj.initialBalance, 'initialBalance') };
}

/**
 * `Idempotency-Key` vem do header e é a fonte da verdade. O corpo não carrega
 * a key (se carregar, ela é ignorada) e o header não entra no payloadHash.
 */
export function parseWagerRequest(body: unknown, idempotencyKey: string | undefined): ProcessWagerCommand {
  if (idempotencyKey === undefined || idempotencyKey.trim() === '') {
    throw new InvalidArgumentError('Idempotency-Key header is required');
  }
  const obj = asObject(body, 'body');
  return {
    idempotencyKey,
    providerId: str(obj, 'providerId'),
    externalTransactionId: str(obj, 'externalTransactionId'),
    playerId: str(obj, 'playerId'),
    walletId: str(obj, 'walletId'),
    roundId: str(obj, 'roundId'),
    gameId: str(obj, 'gameId'),
    kind: str(obj, 'kind'),
    money: money(obj.money, 'money'),
    referenceExternalTransactionId: optionalStr(obj, 'referenceExternalTransactionId'),
  };
}

export function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d{1,4}$/.test(raw)) throw new InvalidArgumentError('limit must be a positive integer');
  return Number(raw);
}
