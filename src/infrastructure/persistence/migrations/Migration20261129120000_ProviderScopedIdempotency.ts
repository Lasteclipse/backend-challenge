import { Migration } from '@mikro-orm/migrations';

/**
 * A Idempotency-Key passa a ser única POR PROVEDOR.
 *
 * Com a unicidade global, um provedor que usasse (por acaso ou de propósito)
 * a mesma key de outro recebia 409 com o id da transação do outro no corpo —
 * vazamento entre provedores — e podia "ocupar" keys alheias. Cada provedor
 * tem seu próprio espaço de keys.
 */
export class Migration20261129120000_ProviderScopedIdempotency extends Migration {
  async up(): Promise<void> {
    this.addSql(`alter table wager_transactions drop constraint wager_tx_idempotency_key_uq;`);
    this.addSql(`
      alter table wager_transactions
        add constraint wager_tx_provider_idempotency_key_uq unique (provider_id, idempotency_key);
    `);
  }

  override async down(): Promise<void> {
    // Falha se já existirem keys repetidas entre provedores: voltar exigiria decidir qual fica.
    this.addSql(`alter table wager_transactions drop constraint wager_tx_provider_idempotency_key_uq;`);
    this.addSql(`alter table wager_transactions add constraint wager_tx_idempotency_key_uq unique (idempotency_key);`);
  }
}
