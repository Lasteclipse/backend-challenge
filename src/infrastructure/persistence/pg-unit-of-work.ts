import {
  ConnectionException,
  DeadlockException,
  LockWaitTimeoutException,
  UniqueConstraintViolationException,
  type MikroORM,
} from '@mikro-orm/postgresql';
import type { TransactionalRepositories, UnitOfWork } from '../../application/ports/unit-of-work.ts';
import { TransientInfrastructureError, UniqueViolationError } from '../../application/errors.ts';
import {
  ConcurrentWalletUpdateError,
  PgLedgerRepository,
  PgWagerTransactionRepository,
  PgWalletRepository,
} from './pg-repositories.ts';
import { PgInboxRepository, PgOutboxRepository } from './pg-messaging-repositories.ts';
import { SpanKind, withSpan } from '../observability/tracing.ts';
import { metrics } from '../observability/metrics.ts';

export interface PgUnitOfWorkOptions {
  /**
   * Tempo máximo esperando o lock de uma wallet. Passou disso, a operação
   * falha como transitória (nada gravado) em vez de segurar a conexão.
   */
  lockTimeoutMs?: number;
  /** Tempo máximo de uma instrução SQL. */
  statementTimeoutMs?: number;
  /** Transação aberta e parada por mais que isso é desfeita pelo PostgreSQL. */
  idleInTransactionTimeoutMs?: number;
}

/**
 * Unidade de trabalho sobre `em.transactional()`: um EntityManager novo (fork)
 * por execução, uma transação SQL, repositórios ligados a ela.
 */
export class PgUnitOfWork implements UnitOfWork {
  private readonly lockTimeoutMs: number;
  private readonly statementTimeoutMs: number;
  private readonly idleInTransactionTimeoutMs: number;

  constructor(
    private readonly orm: MikroORM,
    options: PgUnitOfWorkOptions = {},
  ) {
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
    this.statementTimeoutMs = options.statementTimeoutMs ?? 10_000;
    this.idleInTransactionTimeoutMs = options.idleInTransactionTimeoutMs ?? 30_000;
  }

  async run<T>(work: (repos: TransactionalRepositories) => Promise<T>): Promise<T> {
    // O span inclui a espera por uma conexão do pool: o gargalo medido no teste de carga aparece aqui.
    return withSpan('db.transaction', { kind: SpanKind.CLIENT, attributes: { 'db.system.name': 'postgresql' } }, () =>
      this.runTransaction(work),
    );
  }

  private async runTransaction<T>(work: (repos: TransactionalRepositories) => Promise<T>): Promise<T> {
    try {
      return await this.orm.em.fork().transactional(async (em) => {
        // SET LOCAL vale só para esta transação.
        //  - lock_timeout: não esperar para sempre pelo lock de uma wallet;
        //  - statement_timeout: nenhuma instrução segura a wallet por tempo indefinido;
        //  - idle_in_transaction_session_timeout: se o processo travar com a
        //    transação aberta (sem morrer), o PostgreSQL desfaz e solta o lock.
        await em.execute(`set local lock_timeout = ${Math.trunc(this.lockTimeoutMs)}`);
        await em.execute(`set local statement_timeout = ${Math.trunc(this.statementTimeoutMs)}`);
        await em.execute(
          `set local idle_in_transaction_session_timeout = ${Math.trunc(this.idleInTransactionTimeoutMs)}`,
        );
        return work({
          wallets: new PgWalletRepository(em),
          transactions: new PgWagerTransactionRepository(em),
          ledger: new PgLedgerRepository(em),
          outbox: new PgOutboxRepository(em),
          inbox: new PgInboxRepository(em),
        });
      });
    } catch (err) {
      const translated = translateDatabaseError(err);
      if (translated instanceof TransientInfrastructureError && translated.reason !== 'DATABASE_UNAVAILABLE') {
        metrics.lockConflicts.inc({ reason: translated.reason });
      }
      throw translated;
    }
  }
}

/** SQLSTATE do PostgreSQL tratados como transitórios. */
const TRANSIENT_SQLSTATE: Record<string, TransientInfrastructureError['reason']> = {
  '55P03': 'LOCK_TIMEOUT', // lock_not_available (lock_timeout estourou)
  '40P01': 'DEADLOCK', // deadlock_detected
  '40001': 'CONCURRENT_UPDATE', // serialization_failure
  '57P01': 'DATABASE_UNAVAILABLE', // admin_shutdown
  '57P03': 'DATABASE_UNAVAILABLE', // cannot_connect_now
  '08000': 'DATABASE_UNAVAILABLE',
  '08001': 'DATABASE_UNAVAILABLE',
  '08003': 'DATABASE_UNAVAILABLE',
  '08006': 'DATABASE_UNAVAILABLE',
};

function sqlState(err: unknown): string | undefined {
  const e = err as { sqlState?: string; code?: string; cause?: { code?: string } } | null;
  return e?.sqlState ?? e?.code ?? e?.cause?.code;
}

/** Exportado para teste: erro do banco → erro da aplicação (transitório, unicidade) ou o próprio erro. */
export function translateDatabaseError(err: unknown): unknown {
  if (err instanceof LockWaitTimeoutException) return new TransientInfrastructureError('LOCK_TIMEOUT', err);
  if (err instanceof DeadlockException) return new TransientInfrastructureError('DEADLOCK', err);
  const state = sqlState(err);
  const transientReason = state ? TRANSIENT_SQLSTATE[state] : undefined;
  if (transientReason) return new TransientInfrastructureError(transientReason, err);
  if (err instanceof ConnectionException) return new TransientInfrastructureError('DATABASE_UNAVAILABLE', err);
  if (err instanceof ConcurrentWalletUpdateError) return new TransientInfrastructureError('CONCURRENT_UPDATE', err);
  if (err instanceof UniqueConstraintViolationException) {
    return new UniqueViolationError(constraintName(err), err);
  }
  if (isConnectionRefused(err)) return new TransientInfrastructureError('DATABASE_UNAVAILABLE', err);
  return err;
}

function constraintName(err: UniqueConstraintViolationException): string | undefined {
  const fromDriver = (err as unknown as { constraint?: string }).constraint;
  if (fromDriver) return fromDriver;
  return /unique constraint "([^"]+)"/.exec(err.message)?.[1];
}

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE']);

/**
 * Conexão perdida que o driver `pg` relata SEM SQLSTATE nem código de rede:
 * acontece quando o PostgreSQL reinicia e o pool devolve uma conexão que já
 * caiu. Achado no teste de caos (scripts/chaos.sh): sem isto, essas falhas
 * viravam 500 em vez de 503 + Retry-After.
 */
const LOST_CONNECTION_MESSAGES =
  /connection error and is not queryable|Client was closed and is not queryable|Connection terminated|Connection is closed/i;

function isConnectionRefused(err: unknown): boolean {
  // Percorre a cadeia (o MikroORM embrulha o erro do driver em `cause`/`previous`).
  for (let e = err as { cause?: unknown; previous?: unknown; message?: unknown } | undefined, depth = 0; e && depth < 5; depth++) {
    const code = sqlState(e);
    if (code && NETWORK_CODES.has(code)) return true;
    if (typeof e.message === 'string' && LOST_CONNECTION_MESSAGES.test(e.message)) return true;
    e = (e.cause ?? e.previous) as typeof e;
  }
  return false;
}
