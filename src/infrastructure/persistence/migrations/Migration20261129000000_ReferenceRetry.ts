import { Migration } from '@mikro-orm/migrations';

/**
 * Controle das novas tentativas de transações em PENDING_REFERENCE: quantas
 * já foram feitas e quando tentar de novo (backoff exponencial). O índice
 * parcial deixa o worker achar as pendências vencidas sem varrer a tabela.
 */
export class Migration20261129000000_ReferenceRetry extends Migration {
  async up(): Promise<void> {
    this.addSql(`
      alter table wager_transactions
        add column reference_attempts integer not null default 0
          constraint wager_tx_reference_attempts_ck check (reference_attempts >= 0),
        add column next_reference_attempt_at timestamptz;
    `);
    this.addSql(`
      create index wager_tx_reference_retry_due_idx
        on wager_transactions (next_reference_attempt_at)
        where status = 'PENDING_REFERENCE';
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists wager_tx_reference_retry_due_idx;`);
    this.addSql(`
      alter table wager_transactions
        drop column if exists next_reference_attempt_at,
        drop column if exists reference_attempts;
    `);
  }
}
