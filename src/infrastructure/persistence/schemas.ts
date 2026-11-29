import { EntitySchema } from '@mikro-orm/postgresql';

/**
 * Mapeamento das tabelas no MikroORM com `EntitySchema`: registros planos,
 * sem decorators e sem nenhuma dependência no domínio. A conversão registro ⇄
 * objeto de domínio fica em `mappers.ts`.
 *
 * Colunas em snake_case vêm da naming strategy padrão (walletVersion → wallet_version).
 * `decimal` volta do driver como string ("975.00"), que vai direto para `Money.from`.
 */

const timestamptz = { type: 'datetime', columnType: 'timestamptz' } as const;
const money = { type: 'decimal', precision: 20, scale: 2 } as const;
const currency = { type: 'string', columnType: 'char(3)' } as const;

export interface WalletRecord {
  id: string;
  playerId: string;
  currency: string;
  balance: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export const WalletSchema = new EntitySchema<WalletRecord>({
  name: 'WalletRecord',
  tableName: 'wallets',
  properties: {
    id: { type: 'uuid', primary: true },
    playerId: { type: 'text' },
    currency,
    balance: money,
    version: { type: 'integer' },
    createdAt: timestamptz,
    updatedAt: timestamptz,
  },
});

export interface WagerTransactionRecord {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  amount: string;
  currency: string;
  referenceExternalTransactionId: string | null;
  referenceTransactionId: string | null;
  status: string;
  failureCode: string | null;
  /** Saldo da wallet no momento em que a transação foi decidida (para o replay). */
  observedBalance: string | null;
  createdAt: Date;
  processedAt: Date | null;
  updatedAt: Date;
}

export const WagerTransactionSchema = new EntitySchema<WagerTransactionRecord>({
  name: 'WagerTransactionRecord',
  tableName: 'wager_transactions',
  properties: {
    id: { type: 'uuid', primary: true },
    providerId: { type: 'text' },
    externalTransactionId: { type: 'text' },
    idempotencyKey: { type: 'text' },
    payloadHash: { type: 'string', columnType: 'char(64)' },
    walletId: { type: 'uuid' },
    playerId: { type: 'text' },
    roundId: { type: 'text' },
    gameId: { type: 'text' },
    kind: { type: 'text' },
    amount: money,
    currency,
    referenceExternalTransactionId: { type: 'text', nullable: true },
    referenceTransactionId: { type: 'uuid', nullable: true },
    status: { type: 'text' },
    failureCode: { type: 'text', nullable: true },
    observedBalance: { ...money, nullable: true },
    createdAt: timestamptz,
    processedAt: { ...timestamptz, nullable: true },
    updatedAt: timestamptz,
  },
});

export interface LedgerEntryRecord {
  id: string;
  walletId: string;
  transactionId: string;
  walletVersion: number;
  direction: string;
  amount: string;
  currency: string;
  balanceBefore: string;
  balanceAfter: string;
  createdAt: Date;
}

export const LedgerEntrySchema = new EntitySchema<LedgerEntryRecord>({
  name: 'LedgerEntryRecord',
  tableName: 'wallet_ledger_entries',
  properties: {
    id: { type: 'uuid', primary: true },
    walletId: { type: 'uuid' },
    transactionId: { type: 'uuid' },
    walletVersion: { type: 'integer' },
    direction: { type: 'text' },
    amount: money,
    currency,
    balanceBefore: money,
    balanceAfter: money,
    createdAt: timestamptz,
  },
});

export interface OutboxRecord {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt: Date | null;
  publishedAt: Date | null;
  lastError: string | null;
  traceParent: string | null;
}

export const OutboxSchema = new EntitySchema<OutboxRecord>({
  name: 'OutboxRecord',
  tableName: 'outbox_messages',
  properties: {
    id: { type: 'uuid', primary: true },
    aggregateId: { type: 'text' },
    eventType: { type: 'text' },
    payload: { type: 'json', columnType: 'jsonb' },
    occurredAt: timestamptz,
    attempts: { type: 'integer' },
    nextAttemptAt: { ...timestamptz, nullable: true },
    publishedAt: { ...timestamptz, nullable: true },
    lastError: { type: 'text', nullable: true },
    traceParent: { type: 'text', nullable: true },
  },
});

export const PERSISTENCE_SCHEMAS = [WalletSchema, WagerTransactionSchema, LedgerEntrySchema, OutboxSchema];
