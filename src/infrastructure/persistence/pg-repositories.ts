import { LockMode, type EntityManager } from '@mikro-orm/postgresql';
import { Money } from '../../domain/shared/money.ts';
import type { Wallet } from '../../domain/wallet/wallet.ts';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry.ts';
import { WagerTransactionStatus, type WagerTransaction } from '../../domain/wagering/wager-transaction.ts';
import type {
  LedgerPage,
  LedgerRepository,
  WagerTransactionRepository,
  WalletRepository,
} from '../../application/ports/repositories.ts';
import {
  NON_TERMINAL_STATUSES,
  REVERSAL_KINDS,
  fromLedgerEntry,
  fromWagerTransaction,
  fromWallet,
  toLedgerEntry,
  toWagerTransaction,
  toWallet,
} from './mappers.ts';
import { LedgerEntrySchema, WagerTransactionSchema, WalletSchema } from './schemas.ts';
import { metrics } from '../observability/metrics.ts';

/**
 * Estratégia de escrita: comandos explícitos (`insert`, `nativeUpdate`) em vez
 * do change tracking do Unit of Work. Em escrita financeira, cada comando SQL
 * fica visível e condicionado (version esperada, status não terminal), e a
 * ordem dos INSERTs segue a ordem das chamadas, que respeita as FKs.
 * Leituras usam o EntityManager normalmente, com LockMode para o FOR UPDATE.
 */

/** A linha da wallet não estava na version esperada: alguém gravou no meio. */
export class ConcurrentWalletUpdateError extends Error {
  constructor(walletId: string, expectedVersion: number) {
    super(`Wallet ${walletId} was modified concurrently (expected version ${expectedVersion})`);
    this.name = 'ConcurrentWalletUpdateError';
  }
}

/** A transação já estava em estado terminal no banco. */
export class TransactionAlreadyFinalizedError extends Error {
  constructor(transactionId: string) {
    super(`Wager transaction ${transactionId} is already finalized`);
    this.name = 'TransactionAlreadyFinalizedError';
  }
}

export class PgWalletRepository implements WalletRepository {
  constructor(private readonly em: EntityManager) {}

  async findById(id: string, options: { forUpdate?: boolean } = {}): Promise<Wallet | undefined> {
    const started = performance.now();
    const record = await this.em.findOne(
      WalletSchema,
      { id },
      options.forUpdate ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : {},
    );
    // Tempo esperando o lock: uma wallet "quente" aparece aqui antes de virar timeout.
    if (options.forUpdate) metrics.lockWait.observe((performance.now() - started) / 1000);
    return record ? toWallet(record) : undefined;
  }

  async findByPlayerAndCurrency(playerId: string, currency: string): Promise<Wallet | undefined> {
    const record = await this.em.findOne(WalletSchema, { playerId, currency });
    return record ? toWallet(record) : undefined;
  }

  async insert(wallet: Wallet): Promise<void> {
    await this.em.insert(WalletSchema, fromWallet(wallet));
  }

  async saveBalance(wallet: Wallet, expectedVersion: number): Promise<void> {
    const r = fromWallet(wallet);
    const affected = await this.em.nativeUpdate(
      WalletSchema,
      { id: wallet.id, version: expectedVersion },
      { balance: r.balance, version: r.version, updatedAt: r.updatedAt },
    );
    if (affected !== 1) throw new ConcurrentWalletUpdateError(wallet.id, expectedVersion);
  }
}

export class PgWagerTransactionRepository implements WagerTransactionRepository {
  constructor(private readonly em: EntityManager) {}

  async findById(id: string): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(WagerTransactionSchema, { id }, { refresh: true });
    return record ? toWagerTransaction(record) : undefined;
  }

  async findByIdempotencyKey(providerId: string, idempotencyKey: string): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(WagerTransactionSchema, { providerId, idempotencyKey }, { refresh: true });
    return record ? toWagerTransaction(record) : undefined;
  }

  async findByProviderExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<WagerTransaction | undefined> {
    const record = await this.em.findOne(
      WagerTransactionSchema,
      { providerId, externalTransactionId },
      { refresh: true },
    );
    return record ? toWagerTransaction(record) : undefined;
  }

  async insert(transaction: WagerTransaction, at: Date, observedBalance?: Money): Promise<void> {
    await this.em.insert(WagerTransactionSchema, fromWagerTransaction(transaction, at, observedBalance));
  }

  async saveStatus(transaction: WagerTransaction, at: Date, observedBalance?: Money): Promise<void> {
    const r = fromWagerTransaction(transaction, at, observedBalance);
    const affected = await this.em.nativeUpdate(
      WagerTransactionSchema,
      { id: transaction.id, status: { $in: NON_TERMINAL_STATUSES } },
      {
        status: r.status,
        failureCode: r.failureCode,
        referenceTransactionId: r.referenceTransactionId,
        processedAt: r.processedAt,
        updatedAt: r.updatedAt,
        ...(r.observedBalance !== null ? { observedBalance: r.observedBalance } : {}),
      },
    );
    if (affected !== 1) throw new TransactionAlreadyFinalizedError(transaction.id);
  }

  async observedBalance(transactionId: string): Promise<Money | undefined> {
    // O saldo observado é da WALLET: usa a moeda dela, não a da transação
    // (uma operação em USD rejeitada numa wallet BRL observou um saldo em BRL).
    const [row] = await this.em.execute<Array<{ observed: string | null; currency: string }>>(
      `select t.observed_balance::text as observed, w.currency
         from wager_transactions t join wallets w on w.id = t.wallet_id
        where t.id = ?`,
      [transactionId],
    );
    if (!row || row.observed === null) return undefined;
    return Money.from({ amount: row.observed, currency: row.currency });
  }

  async findPendingReferencing(providerId: string, externalTransactionId: string): Promise<WagerTransaction[]> {
    const records = await this.em.find(
      WagerTransactionSchema,
      {
        providerId,
        referenceExternalTransactionId: externalTransactionId,
        status: WagerTransactionStatus.PendingReference,
      },
      { orderBy: { createdAt: 'asc', id: 'asc' }, refresh: true },
    );
    return records.map(toWagerTransaction);
  }

  async isReversed(transactionId: string): Promise<boolean> {
    const count = await this.em.count(WagerTransactionSchema, {
      referenceTransactionId: transactionId,
      kind: { $in: REVERSAL_KINDS },
      status: WagerTransactionStatus.Processed,
    });
    return count > 0;
  }

  async scheduleReferenceRetry(transactionId: string, attempts: number, nextAttemptAt: Date): Promise<void> {
    await this.em.execute(
      `update wager_transactions
          set reference_attempts = ?, next_reference_attempt_at = ?
        where id = ? and status = 'PENDING_REFERENCE'`,
      [attempts, nextAttemptAt, transactionId],
    );
  }

  async claimDueReferenceRetries(
    now: Date,
    leaseUntil: Date,
    limit: number,
  ): Promise<Array<{ id: string; attempts: number }>> {
    // SKIP LOCKED: duas instâncias rodando o worker pegam pendências diferentes.
    // O "lease" empurra o próximo horário: se este worker morrer, a pendência
    // volta a vencer depois do lease e outra instância assume.
    const rows = await this.em.execute<Array<{ id: string; reference_attempts: number }>>(
      `update wager_transactions t
          set next_reference_attempt_at = ?
         from (select id from wager_transactions
                where status = 'PENDING_REFERENCE' and next_reference_attempt_at <= ?
                order by next_reference_attempt_at
                limit ? for update skip locked) due
        where t.id = due.id
        returning t.id, t.reference_attempts`,
      [leaseUntil, now, limit],
    );
    return rows.map((r) => ({ id: r.id, attempts: r.reference_attempts }));
  }
}

export class PgLedgerRepository implements LedgerRepository {
  constructor(private readonly em: EntityManager) {}

  async insert(entry: WalletLedgerEntry): Promise<void> {
    await this.em.insert(LedgerEntrySchema, fromLedgerEntry(entry));
  }

  async listByWallet(
    walletId: string,
    options: { afterVersion?: number | undefined; limit: number },
  ): Promise<LedgerPage> {
    const where =
      options.afterVersion !== undefined
        ? { walletId, walletVersion: { $gt: options.afterVersion } }
        : { walletId };
    // Busca um a mais para saber se existe próxima página.
    const records = await this.em.find(LedgerEntrySchema, where, {
      orderBy: { walletVersion: 'asc' },
      limit: options.limit + 1,
    });
    const page = records.slice(0, options.limit).map(toLedgerEntry);
    const hasMore = records.length > options.limit;
    return { entries: page, nextAfterVersion: hasMore ? page.at(-1)?.walletVersion : undefined };
  }

  async reconstructBalance(walletId: string, currency: string): Promise<{ balance: Money; entries: number }> {
    // A soma é feita no PostgreSQL, em numeric: exata, e devolvida como texto.
    const [row] = await this.em.execute<Array<{ total: string; entries: string }>>(
      `select coalesce(sum(case direction when 'CREDIT' then amount else -amount end), 0)::numeric(20, 2)::text as total,
              count(*)::text as entries
         from wallet_ledger_entries
        where wallet_id = ?`,
      [walletId],
    );
    const total = row?.total ?? '0.00';
    // Soma negativa só aconteceria com o banco corrompido; mesmo assim, o valor é reportado, não escondido.
    const balance = total.startsWith('-')
      ? Money.from({ amount: total.slice(1), currency }).negate()
      : Money.from({ amount: total, currency });
    return { balance, entries: Number(row?.entries ?? 0) };
  }
}
