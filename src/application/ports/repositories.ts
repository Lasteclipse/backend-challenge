import type { Money } from '../../domain/shared/money.ts';
import type { Wallet } from '../../domain/wallet/wallet.ts';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry.ts';
import type { HouseAccount, TrialBalance } from '../../domain/ledger/journal-entry.ts';
import type { WagerTransaction } from '../../domain/wagering/wager-transaction.ts';
import type { OutboxMessage } from '../../domain/messaging/outbox-message.ts';
import type { InboxMessage } from '../../domain/messaging/inbox-message.ts';

/**
 * Portas de persistência usadas pelos casos de uso. A aplicação depende só
 * destas interfaces; a implementação (PostgreSQL via MikroORM) fica na
 * infraestrutura. Todas operam dentro da transação SQL corrente.
 */

export interface WalletRepository {
  /** `forUpdate` trava a linha (SELECT … FOR UPDATE) até o fim da transação. */
  findById(id: string, options?: { forUpdate?: boolean }): Promise<Wallet | undefined>;
  findByPlayerAndCurrency(playerId: string, currency: string): Promise<Wallet | undefined>;
  insert(wallet: Wallet): Promise<void>;
  /**
   * Grava saldo e version. Condicionado à version lida (`expectedVersion`):
   * uma segunda barreira além do lock; se não bater, lança ConcurrentWalletUpdateError.
   */
  saveBalance(wallet: Wallet, expectedVersion: number): Promise<void>;
}

export interface WagerTransactionRepository {
  findById(id: string): Promise<WagerTransaction | undefined>;
  /** Busca pela key DENTRO do provedor: cada provedor tem seu próprio espaço de keys. */
  findByIdempotencyKey(providerId: string, idempotencyKey: string): Promise<WagerTransaction | undefined>;
  findByProviderExternalId(providerId: string, externalTransactionId: string): Promise<WagerTransaction | undefined>;
  /** `observedBalance`: saldo da wallet quando a transação foi decidida (devolvido no replay). */
  insert(transaction: WagerTransaction, at: Date, observedBalance?: Money): Promise<void>;
  /** Grava a mudança de status. Só altera linhas ainda não terminais. */
  saveStatus(transaction: WagerTransaction, at: Date, observedBalance?: Money): Promise<void>;
  /** A transação já foi revertida por um REFUND ou ROLLBACK processado? */
  isReversed(transactionId: string): Promise<boolean>;
  /** Saldo observado gravado com a transação. */
  observedBalance(transactionId: string): Promise<Money | undefined>;
  /** Transações em PENDING_REFERENCE que esperam por (providerId, externalTransactionId). */
  findPendingReferencing(providerId: string, externalTransactionId: string): Promise<WagerTransaction[]>;
  /** Agenda a próxima tentativa de uma pendência de referência. */
  scheduleReferenceRetry(transactionId: string, attempts: number, nextAttemptAt: Date): Promise<void>;
  /**
   * Reserva pendências vencidas para ESTE worker: lê com SKIP LOCKED e empurra
   * o próximo horário para `leaseUntil`, então outra instância não pega as mesmas.
   */
  claimDueReferenceRetries(now: Date, leaseUntil: Date, limit: number): Promise<Array<{ id: string; attempts: number }>>;
}

export interface OutboxRepository {
  add(message: OutboxMessage): Promise<void>;
  /** Mensagens pendentes e vencidas, travadas com FOR UPDATE SKIP LOCKED: cada publisher pega linhas diferentes. */
  claimDue(now: Date, limit: number): Promise<OutboxMessage[]>;
  markPublished(message: OutboxMessage): Promise<void>;
  /** Marca várias de uma vez (um UPDATE só). */
  markManyPublished(messages: OutboxMessage[], at: Date): Promise<void>;
  saveRetry(message: OutboxMessage, error: string): Promise<void>;
  /** Pendentes e idade da mais antiga (outbox lag). */
  pendingStats(now: Date): Promise<{ pending: number; oldestAgeMs: number }>;
}

export interface InboxRepository {
  /**
   * Registra a mensagem como recebida e processada. Devolve `false` se ela já
   * estava registrada (reentrega): quem chama não deve processar de novo.
   */
  register(message: InboxMessage): Promise<boolean>;
  /** Hash do conteúdo com que a mensagem foi registrada (para detectar messageId reaproveitado). */
  findPayloadHash(consumerName: string, messageId: string): Promise<string | undefined>;
}

export interface LedgerPage {
  entries: WalletLedgerEntry[];
  /** walletVersion do último lançamento da página, para pedir a próxima; ausente na última página. */
  nextAfterVersion: number | undefined;
}

export interface LedgerRepository {
  /**
   * Grava o lançamento da wallet E as duas pernas de partidas dobradas dele
   * (carteira × `counterAccount`). O banco recusa, no COMMIT, lançamento sem as duas pernas.
   */
  insert(entry: WalletLedgerEntry, counterAccount: HouseAccount): Promise<void>;
  /** Saldo da conta `wallet:<id>` no livro de partidas dobradas. */
  journalWalletBalance(walletId: string, currency: string): Promise<Money>;
  /**
   * Balancete: saldo de cada conta numa moeda (a soma de tudo tem de ser zero)
   * e a soma dos saldos materializados das carteiras, lidos NUM SÓ comando SQL
   * (mesmo snapshot: um commit no meio não gera divergência falsa).
   */
  trialBalance(currency: string): Promise<TrialBalance & { storedWalletsTotal: Money }>;
  /**
   * Lançamentos na ordem em que aconteceram (walletVersion crescente), a partir
   * de `afterVersion`, exclusivo. walletVersion é única por wallet e nunca muda,
   * então o cursor é estável mesmo com novos lançamentos chegando.
   */
  listByWallet(walletId: string, options: { afterVersion?: number | undefined; limit: number }): Promise<LedgerPage>;
  /** Saldo reconstruído pelo ledger (soma dos créditos menos débitos) e quantidade de lançamentos. */
  reconstructBalance(walletId: string, currency: string): Promise<{ balance: Money; entries: number }>;
}
