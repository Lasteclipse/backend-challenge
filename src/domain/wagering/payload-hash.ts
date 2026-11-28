import { createHash } from 'node:crypto';
import type { MoneyProps } from '../shared/money.ts';
import { InvalidArgumentError } from '../shared/domain-error.ts';

/**
 * JSON canônico: chaves de objeto em ordem alfabética (recursivo), sem espaços,
 * propriedades `undefined` omitidas. A mesma informação sempre gera a mesma
 * string, independente da ordem em que os campos chegaram.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new InvalidArgumentError('canonicalJson: non-finite number');
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
    }
    default:
      throw new InvalidArgumentError(`canonicalJson: unsupported type ${typeof value}`);
  }
}

/** Campos de negócio que identificam uma operação. Header e metadados de transporte ficam de fora. */
export interface WagerPayload {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  referenceExternalTransactionId?: string | undefined;
}

/**
 * `payloadHash` = SHA-256 (hex minúsculo) do JSON canônico dos campos de
 * negócio. Copia campo a campo para que propriedades extras do objeto de
 * entrada (ex.: metadados de transporte) nunca entrem no hash.
 */
export function computeWagerPayloadHash(payload: WagerPayload): string {
  const businessFields: WagerPayload = {
    providerId: payload.providerId,
    externalTransactionId: payload.externalTransactionId,
    playerId: payload.playerId,
    walletId: payload.walletId,
    roundId: payload.roundId,
    gameId: payload.gameId,
    kind: payload.kind,
    money: { amount: payload.money.amount, currency: payload.money.currency },
    referenceExternalTransactionId: payload.referenceExternalTransactionId,
  };
  return sha256Hex(canonicalJson(businessFields));
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
