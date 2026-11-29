import { Migration } from '@mikro-orm/migrations';

/**
 * Registros de auditoria imutáveis no schema, como o ledger já era.
 *
 * O domínio já trata PROCESSED, REJECTED e FAILED como terminais, e o
 * repositório só atualiza o que pode mudar. Mas o banco aceitava, de qualquer
 * conexão com UPDATE (inclusive a da aplicação):
 * - reescrever uma transação já decidida (valor, tipo, status), apagando a
 *   trilha de auditoria sem rastro;
 * - trocar o dono (player_id) ou a moeda de uma wallet.
 *
 * Agora:
 * - wager_transactions: linha terminal não muda mais; os campos de negócio (o
 *   que o provedor enviou e o hash) nunca mudam, nem com a transação pendente
 *   — só status, resultado e agendamento de retentativa evoluem; DELETE recusado;
 * - wallets: id, player_id, currency e created_at fixos; só saldo, versão e
 *   updated_at mudam (e o trigger deferred já amarra saldo ↔ ledger); DELETE recusado.
 *
 * O DELETE já não é permitido ao papel wager_app; o trigger vale também para o dono.
 */
export class Migration20261129140000_ImmutableRecords extends Migration {
  async up(): Promise<void> {
    this.addSql(`
      create function wager_tx_guard_mutation() returns trigger language plpgsql as $$
      begin
        if tg_op = 'DELETE' then
          raise exception 'wager_transactions rows cannot be deleted (%)', old.id
            using errcode = 'restrict_violation';
        end if;
        if old.status in ('PROCESSED', 'REJECTED', 'FAILED') then
          raise exception 'wager transaction % is % (terminal) and cannot change', old.id, old.status
            using errcode = 'restrict_violation';
        end if;
        if (new.id, new.provider_id, new.external_transaction_id, new.idempotency_key, new.payload_hash,
            new.wallet_id, new.player_id, new.round_id, new.game_id, new.kind, new.amount, new.currency,
            new.reference_external_transaction_id, new.created_at)
           is distinct from
           (old.id, old.provider_id, old.external_transaction_id, old.idempotency_key, old.payload_hash,
            old.wallet_id, old.player_id, old.round_id, old.game_id, old.kind, old.amount, old.currency,
            old.reference_external_transaction_id, old.created_at) then
          raise exception 'wager transaction %: business fields are immutable', old.id
            using errcode = 'restrict_violation';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`
      create trigger wager_tx_guard_mutation
        before update or delete on wager_transactions
        for each row execute function wager_tx_guard_mutation();
    `);

    this.addSql(`
      create function wallets_guard_identity() returns trigger language plpgsql as $$
      begin
        if tg_op = 'DELETE' then
          raise exception 'wallets cannot be deleted (%)', old.id using errcode = 'restrict_violation';
        end if;
        if (new.id, new.player_id, new.currency, new.created_at)
           is distinct from (old.id, old.player_id, old.currency, old.created_at) then
          raise exception 'wallet %: id, player_id, currency and created_at are immutable', old.id
            using errcode = 'restrict_violation';
        end if;
        return new;
      end;
      $$;
    `);
    this.addSql(`
      create trigger wallets_guard_identity
        before update or delete on wallets
        for each row execute function wallets_guard_identity();
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`drop trigger if exists wallets_guard_identity on wallets;`);
    this.addSql(`drop function if exists wallets_guard_identity();`);
    this.addSql(`drop trigger if exists wager_tx_guard_mutation on wager_transactions;`);
    this.addSql(`drop function if exists wager_tx_guard_mutation();`);
  }
}
