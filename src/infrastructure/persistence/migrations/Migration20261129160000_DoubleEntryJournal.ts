import { Migration } from '@mikro-orm/migrations';

/**
 * Ledger de partidas dobradas (diferencial opcional do enunciado, seção 6.4).
 *
 * `wallet_ledger_entries` continua sendo o extrato de cada carteira. Cada
 * lançamento dele ganha um par de postagens em `journal_postings`: a perna da
 * carteira (`wallet:<id>`, mesmo valor e sinal do lançamento) e a perna da casa
 * (`house:funding` na abertura, `house:wagering` nas apostas), com sinal oposto.
 *
 * Garantias no schema:
 * - cada lançamento da wallet tem EXATAMENTE duas postagens, de soma zero, e a
 *   perna da carteira bate com o lançamento (constraint trigger deferred, no COMMIT);
 * - postagens append-only (UPDATE, DELETE e TRUNCATE recusados);
 * - valor nunca zero; conta com formato fixo; moeda da carteira.
 * Consequência: a soma de TODAS as postagens de uma moeda é sempre zero, e a
 * soma das contas `wallet:` é igual à soma dos saldos das carteiras.
 *
 * Os lançamentos que já existiam recebem suas postagens aqui (backfill).
 */
export class Migration20261129160000_DoubleEntryJournal extends Migration {
  async up(): Promise<void> {
    this.addSql(`
      create table journal_postings (
        id               uuid           primary key,
        journal_entry_id uuid           not null,
        ledger_entry_id  uuid           not null references wallet_ledger_entries (id),
        transaction_id   uuid           not null references wager_transactions (id),
        account          text           not null
          check (account ~ '^wallet:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 or account in ('house:funding', 'house:wagering')),
        currency         char(3)        not null check (currency ~ '^[A-Z]{3}$'),
        amount           numeric(20, 2) not null check (amount <> 0),
        created_at       timestamptz    not null,
        constraint journal_one_leg_per_account_uq unique (ledger_entry_id, account)
      );
    `);
    this.addSql(`create index journal_postings_account_idx on journal_postings (account, currency);`);

    // Backfill: duas pernas para cada lançamento já existente.
    this.addSql(`
      insert into journal_postings (id, journal_entry_id, ledger_entry_id, transaction_id, account, currency, amount, created_at)
      select gen_random_uuid(), e.id, e.id, e.transaction_id, leg.account, e.currency, leg.amount, e.created_at
        from wallet_ledger_entries e
        join wager_transactions t on t.id = e.transaction_id
        cross join lateral (values
          ('wallet:' || e.wallet_id::text,
           case e.direction when 'CREDIT' then e.amount else -e.amount end),
          (case t.kind when 'OPENING' then 'house:funding' else 'house:wagering' end,
           case e.direction when 'CREDIT' then -e.amount else e.amount end)
        ) as leg(account, amount);
    `);

    this.addSql(`
      create function journal_reject_mutation() returns trigger language plpgsql as $$
      begin
        raise exception 'journal_postings is append-only (% blocked)', tg_op using errcode = 'restrict_violation';
      end;
      $$;
    `);
    this.addSql(`
      create trigger journal_no_update_delete before update or delete on journal_postings
        for each row execute function journal_reject_mutation();
    `);
    this.addSql(`
      create trigger journal_no_truncate before truncate on journal_postings
        for each statement execute function journal_reject_mutation();
    `);

    // No COMMIT: o lançamento da wallet tem exatamente 2 pernas, soma zero, e a
    // perna da carteira repete o lançamento. Vale para lançamento novo e para
    // postagem nova (ninguém pendura uma terceira perna depois).
    this.addSql(`
      create function journal_require_balanced_pair() returns trigger language plpgsql as $$
      declare
        -- Mesma função nas duas tabelas: lê o campo sem referenciar coluna que a outra não tem.
        entry_id uuid := coalesce((to_jsonb(new) ->> 'ledger_entry_id')::uuid, (to_jsonb(new) ->> 'id')::uuid);
        e wallet_ledger_entries%rowtype;
        legs integer;
        total numeric;
        wallet_leg numeric;
        currencies integer;
      begin
        select * into e from wallet_ledger_entries where id = entry_id;
        select count(*), coalesce(sum(amount), 0), count(distinct currency),
               sum(amount) filter (where account = 'wallet:' || e.wallet_id::text)
          into legs, total, currencies, wallet_leg
          from journal_postings where ledger_entry_id = entry_id;
        if legs <> 2 or total <> 0 or currencies <> 1 then
          raise exception 'ledger entry % must have exactly 2 balanced journal legs (legs %, sum %)', entry_id, legs, total
            using errcode = 'check_violation';
        end if;
        if wallet_leg is distinct from (case e.direction when 'CREDIT' then e.amount else -e.amount end) then
          raise exception 'ledger entry %: wallet leg does not match the entry', entry_id
            using errcode = 'check_violation';
        end if;
        if exists (select 1 from journal_postings where ledger_entry_id = entry_id
                    and (currency <> e.currency or transaction_id <> e.transaction_id)) then
          raise exception 'ledger entry %: journal legs must share currency and transaction', entry_id
            using errcode = 'check_violation';
        end if;
        return null;
      end;
      $$;
    `);
    this.addSql(`
      create constraint trigger ledger_requires_journal after insert on wallet_ledger_entries
        deferrable initially deferred
        for each row execute function journal_require_balanced_pair();
    `);
    this.addSql(`
      create constraint trigger journal_requires_balance after insert on journal_postings
        deferrable initially deferred
        for each row execute function journal_require_balanced_pair();
    `);

    this.addSql(`grant select, insert on journal_postings to wager_app;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop trigger if exists ledger_requires_journal on wallet_ledger_entries;`);
    this.addSql(`drop table if exists journal_postings;`);
    this.addSql(`drop function if exists journal_require_balanced_pair();`);
    this.addSql(`drop function if exists journal_reject_mutation();`);
  }
}
