import { Migration } from '@mikro-orm/migrations';

/**
 * Privilégio mínimo: a aplicação conecta com o papel `wager_app`, que NÃO é
 * dono das tabelas nem superusuário.
 *
 * Sem isso, a própria aplicação poderia contornar as garantias do schema: o
 * dono/superusuário pode desligar triggers (`session_replication_role`),
 * dar TRUNCATE, ALTER ou DROP. Com `wager_app`:
 * - ledger: só SELECT e INSERT (append-only também por permissão, não só por trigger);
 * - demais tabelas: SELECT, INSERT e UPDATE; nenhum DELETE em lugar nenhum;
 * - sem TRUNCATE, sem DDL, sem desligar triggers.
 *
 * A senha é do ambiente local (como o resto do .env.docker). Em produção o
 * papel e a senha vêm da infraestrutura (secret manager), e esta migration só
 * aplica os GRANTs.
 */
export class Migration20261129130000_AppRole extends Migration {
  async up(): Promise<void> {
    // Papel é global do cluster: pode já existir (outro banco, outra execução).
    this.addSql(`
      do $$
      begin
        create role wager_app login password 'wager_app' nosuperuser nocreatedb nocreaterole noinherit;
      exception when duplicate_object or unique_violation then null;
      end
      $$;
    `);
    this.addSql(`grant usage on schema public to wager_app;`);
    this.addSql(`grant select, insert, update on wallets, wager_transactions, inbox_messages, outbox_messages to wager_app;`);
    this.addSql(`grant select, insert on wallet_ledger_entries to wager_app;`);
  }

  override async down(): Promise<void> {
    this.addSql(
      `revoke all on wallets, wager_transactions, wallet_ledger_entries, inbox_messages, outbox_messages from wager_app;`,
    );
    this.addSql(`revoke usage on schema public from wager_app;`);
    // O papel não é removido: é global do cluster e pode estar em uso por outro banco.
  }
}
