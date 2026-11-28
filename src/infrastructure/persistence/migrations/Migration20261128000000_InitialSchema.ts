import { Migration } from '@mikro-orm/migrations';

/**
 * Schema inicial. As garantias financeiras ficam no banco, não só no código:
 *
 * - saldo nunca negativo (CHECK);
 * - uma wallet por jogador e moeda (UNIQUE);
 * - operação de provedor não entra duas vezes (UNIQUE por provider+id externo e por idempotency key);
 * - lançamento com aritmética fechada (CHECK) e na moeda da wallet (FK composta);
 * - ledger append-only (trigger recusa UPDATE, DELETE e TRUNCATE);
 * - cada mudança de saldo corresponde a exatamente um lançamento, ligado pela
 *   versão da wallet (UNIQUE wallet_id + wallet_version e constraint trigger
 *   verificada no COMMIT);
 * - uma referência é revertida no máximo uma vez (UNIQUE parcial).
 */
export class Migration20261128000000_InitialSchema extends Migration {
  async up(): Promise<void> {
    // ------------------------------------------------------------------ wallets
    this.addSql(`
      create table wallets (
        id          uuid           primary key,
        player_id   text           not null check (player_id <> ''),
        currency    char(3)        not null check (currency ~ '^[A-Z]{3}$'),
        balance     numeric(20, 2) not null check (balance >= 0),
        version     integer        not null check (version >= 1),
        created_at  timestamptz    not null,
        updated_at  timestamptz    not null,
        constraint wallets_player_currency_uq unique (player_id, currency),
        -- alvo da FK composta do ledger: garante lançamento na moeda da wallet
        constraint wallets_id_currency_uq unique (id, currency)
      );
    `);

    // ------------------------------------------------------- wager_transactions
    this.addSql(`
      create table wager_transactions (
        id                                 uuid           primary key,
        provider_id                        text           not null check (provider_id <> ''),
        external_transaction_id            text           not null check (external_transaction_id <> ''),
        idempotency_key                    text           not null check (idempotency_key <> ''),
        payload_hash                       char(64)       not null check (payload_hash ~ '^[0-9a-f]{64}$'),
        wallet_id                          uuid           not null references wallets (id),
        player_id                          text           not null check (player_id <> ''),
        round_id                           text           not null check (round_id <> ''),
        game_id                            text           not null check (game_id <> ''),
        kind                               text           not null
          check (kind in ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
        amount                             numeric(20, 2) not null check (amount >= 0),
        currency                           char(3)        not null check (currency ~ '^[A-Z]{3}$'),
        reference_external_transaction_id  text,
        reference_transaction_id           uuid           references wager_transactions (id),
        status                             text           not null
          check (status in ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')),
        failure_code                       text,
        created_at                         timestamptz    not null,
        processed_at                       timestamptz,
        updated_at                         timestamptz    not null,

        constraint wager_tx_provider_external_uq unique (provider_id, external_transaction_id),
        constraint wager_tx_idempotency_key_uq unique (idempotency_key),

        -- valor positivo, exceto LOSS (informativo, pode ser zero)
        constraint wager_tx_amount_ck check (kind = 'LOSS' or amount > 0),
        -- REFUND e ROLLBACK exigem referência; BET e OPENING não aceitam
        constraint wager_tx_reference_required_ck check (
          case
            when kind in ('REFUND', 'ROLLBACK') then reference_external_transaction_id is not null
            when kind in ('BET', 'OPENING') then reference_external_transaction_id is null
            else true
          end
        ),
        -- failure_code existe exatamente nos estados REJECTED e FAILED
        constraint wager_tx_failure_code_ck check (
          (status in ('REJECTED', 'FAILED')) = (failure_code is not null)
        ),
        -- processed_at existe exatamente no estado PROCESSED
        constraint wager_tx_processed_at_ck check ((status = 'PROCESSED') = (processed_at is not null)),
        -- referência interna só existe em transação processada
        constraint wager_tx_reference_resolved_ck check (
          reference_transaction_id is null or status = 'PROCESSED'
        )
      );
    `);
    // Uma referência é revertida no máximo uma vez, por REFUND ou ROLLBACK (ARCHITECTURE.md, seção 5.4).
    this.addSql(`
      create unique index wager_tx_single_reversal_uq
        on wager_transactions (reference_transaction_id)
        where kind in ('REFUND', 'ROLLBACK') and status = 'PROCESSED';
    `);
    this.addSql(`create index wager_tx_wallet_created_idx on wager_transactions (wallet_id, created_at);`);
    this.addSql(`
      create index wager_tx_pending_reference_idx
        on wager_transactions (provider_id, reference_external_transaction_id)
        where status = 'PENDING_REFERENCE';
    `);

    // ---------------------------------------------------- wallet_ledger_entries
    this.addSql(`
      create table wallet_ledger_entries (
        id              uuid           primary key,
        wallet_id       uuid           not null,
        transaction_id  uuid           not null references wager_transactions (id),
        wallet_version  integer        not null check (wallet_version >= 1),
        direction       text           not null check (direction in ('DEBIT', 'CREDIT')),
        amount          numeric(20, 2) not null check (amount > 0),
        currency        char(3)        not null,
        balance_before  numeric(20, 2) not null check (balance_before >= 0),
        balance_after   numeric(20, 2) not null check (balance_after >= 0),
        created_at      timestamptz    not null,

        constraint ledger_wallet_currency_fk foreign key (wallet_id, currency) references wallets (id, currency),
        constraint ledger_one_entry_per_transaction_uq unique (transaction_id, wallet_id),
        constraint ledger_one_entry_per_version_uq unique (wallet_id, wallet_version),
        constraint ledger_arithmetic_ck check (
          balance_after = balance_before + case direction when 'CREDIT' then amount else -amount end
        )
      );
    `);
    // Paginação do ledger usa (wallet_id, wallet_version): única, densa e na ordem
    // exata dos lançamentos. O índice da constraint ledger_one_entry_per_version_uq
    // já atende essa consulta.

    // Ledger append-only: nenhuma linha é alterada ou removida.
    this.addSql(`
      create function ledger_reject_mutation() returns trigger language plpgsql as $$
      begin
        raise exception 'wallet_ledger_entries is append-only (% blocked)', tg_op
          using errcode = 'restrict_violation';
      end;
      $$;
    `);
    this.addSql(`
      create trigger ledger_no_update_delete
        before update or delete on wallet_ledger_entries
        for each row execute function ledger_reject_mutation();
    `);
    this.addSql(`
      create trigger ledger_no_truncate
        before truncate on wallet_ledger_entries
        for each statement execute function ledger_reject_mutation();
    `);

    // Saldo e ledger andam juntos: verificado no COMMIT (deferred), quando a
    // wallet e o lançamento já foram gravados na mesma transação.
    this.addSql(`
      create function wallets_require_matching_ledger() returns trigger language plpgsql as $$
      declare
        current wallets%rowtype;
      begin
        select * into current from wallets where id = new.id;

        if tg_op = 'INSERT' then
          if current.version <> 1 then
            raise exception 'wallet % must be created with version 1', new.id using errcode = 'check_violation';
          end if;
          if current.balance > 0 and not exists (
            select 1 from wallet_ledger_entries e
             where e.wallet_id = new.id and e.wallet_version = 1
               and e.direction = 'CREDIT' and e.balance_before = 0 and e.balance_after = current.balance
          ) then
            raise exception 'wallet % has an initial balance without an opening ledger entry', new.id
              using errcode = 'check_violation';
          end if;
          return null;
        end if;

        -- UPDATE: version sobe exatamente quando o saldo muda, um passo por vez.
        if new.balance is distinct from old.balance then
          if new.version <> old.version + 1 then
            raise exception 'wallet % balance changed without a single version increment', new.id
              using errcode = 'check_violation';
          end if;
          if not exists (
            select 1 from wallet_ledger_entries e
             where e.wallet_id = new.id and e.wallet_version = new.version
               and e.balance_before = old.balance and e.balance_after = new.balance
          ) then
            raise exception 'wallet % balance change (v%) has no matching ledger entry', new.id, new.version
              using errcode = 'check_violation';
          end if;
        elsif new.version <> old.version then
          raise exception 'wallet % version changed without a balance change', new.id
            using errcode = 'check_violation';
        end if;
        return null;
      end;
      $$;
    `);
    this.addSql(`
      create constraint trigger wallets_matching_ledger
        after insert or update on wallets
        deferrable initially deferred
        for each row execute function wallets_require_matching_ledger();
    `);

    // ---------------------------------------------------------- inbox / outbox
    this.addSql(`
      create table inbox_messages (
        consumer_name  text        not null check (consumer_name <> ''),
        message_id     text        not null check (message_id <> ''),
        payload_hash   char(64)    not null,
        received_at    timestamptz not null,
        processed_at   timestamptz,
        primary key (consumer_name, message_id)
      );
    `);
    this.addSql(`
      create table outbox_messages (
        id               uuid        primary key,
        aggregate_id     text        not null,
        event_type       text        not null,
        payload          jsonb       not null,
        occurred_at      timestamptz not null,
        attempts         integer     not null default 0 check (attempts >= 0),
        next_attempt_at  timestamptz,
        published_at     timestamptz,
        last_error       text
      );
    `);
    // O publisher só varre o que está pendente.
    this.addSql(`
      create index outbox_pending_idx on outbox_messages (next_attempt_at nulls first, occurred_at)
        where published_at is null;
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists outbox_messages;`);
    this.addSql(`drop table if exists inbox_messages;`);
    this.addSql(`drop trigger if exists wallets_matching_ledger on wallets;`);
    this.addSql(`drop function if exists wallets_require_matching_ledger();`);
    this.addSql(`drop table if exists wallet_ledger_entries;`);
    this.addSql(`drop function if exists ledger_reject_mutation();`);
    this.addSql(`drop table if exists wager_transactions;`);
    this.addSql(`drop table if exists wallets;`);
  }
}
