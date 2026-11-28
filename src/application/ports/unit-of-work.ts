import type {
  InboxRepository,
  LedgerRepository,
  OutboxRepository,
  WagerTransactionRepository,
  WalletRepository,
} from './repositories.ts';

export interface TransactionalRepositories {
  wallets: WalletRepository;
  transactions: WagerTransactionRepository;
  ledger: LedgerRepository;
  outbox: OutboxRepository;
  inbox: InboxRepository;
}

/**
 * Executa um bloco de trabalho dentro de uma única transação SQL: tudo o que
 * os repositórios gravarem é confirmado junto no COMMIT, ou nada é.
 *
 * Erros de infraestrutura chegam traduzidos para erros da aplicação
 * (TransientInfrastructureError, UniqueViolationError).
 */
export interface UnitOfWork {
  run<T>(work: (repos: TransactionalRepositories) => Promise<T>): Promise<T>;
}

/** Relógio injetável: os casos de uso nunca chamam `new Date()` direto. */
export type Clock = () => Date;
export const systemClock: Clock = () => new Date();
