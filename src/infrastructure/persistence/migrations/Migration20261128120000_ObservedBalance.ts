import { Migration } from '@mikro-orm/migrations';

/**
 * Saldo observado quando a transação foi decidida (processada, rejeitada ou
 * colocada em espera). O replay de idempotência devolve esse valor, e não o
 * saldo atual: "repetir uma operação já processada retorna o resultado
 * original, incluindo o saldo observado naquele momento".
 *
 * Nulo apenas em linhas anteriores a esta migration.
 */
export class Migration20261128120000_ObservedBalance extends Migration {
  async up(): Promise<void> {
    this.addSql(`
      alter table wager_transactions
        add column observed_balance numeric(20, 2)
          constraint wager_tx_observed_balance_ck check (observed_balance >= 0);
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table wager_transactions drop column if exists observed_balance;`);
  }
}
