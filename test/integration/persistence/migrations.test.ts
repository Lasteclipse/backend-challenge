import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';

const TABLES = ['inbox_messages', 'journal_postings', 'outbox_messages', 'wager_transactions', 'wallet_ledger_entries', 'wallets'];
const BEFORE_JOURNAL = TABLES.filter((t) => t !== 'journal_postings');

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase('migrations', { migrate: false });
});
afterAll(async () => {
  await db.destroy();
});

async function existingTables(): Promise<string[]> {
  const rows = await db.orm.em.fork().execute<Array<{ table_name: string }>>(
    `select table_name from information_schema.tables
      where table_schema = 'public' and table_name <> 'mikro_orm_migrations'
      order by table_name`,
  );
  return rows.map((r) => r.table_name);
}

async function existingFunctions(): Promise<string[]> {
  const rows = await db.orm.em.fork().execute<Array<{ proname: string }>>(
    `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' order by p.proname`,
  );
  return rows.map((r) => r.proname);
}

describe('Migrations', () => {
  test('up cria todas as tabelas, funções e triggers', async () => {
    const applied = await db.orm.migrator.up();
    expect(applied.map((m) => m.name)).toEqual([
      'Migration20261128000000_InitialSchema',
      'Migration20261128120000_ObservedBalance',
      'Migration20261129000000_ReferenceRetry',
      'Migration20261129120000_ProviderScopedIdempotency',
      'Migration20261129130000_AppRole',
      'Migration20261129140000_ImmutableRecords',
      'Migration20261129150000_AppColumnPrivileges',
      'Migration20261129160000_DoubleEntryJournal',
      'Migration20261129170000_OutboxTraceContext',
    ]);
    expect(await existingTables()).toEqual(TABLES);
    expect(await existingFunctions()).toEqual([
      'journal_reject_mutation',
      'journal_require_balanced_pair',
      'ledger_reject_mutation',
      'wager_tx_guard_mutation',
      'wallets_guard_identity',
      'wallets_require_matching_ledger',
    ]);
  });

  test('rodar up de novo não aplica nada (idempotente)', async () => {
    expect(await db.orm.migrator.up()).toHaveLength(0);
  });

  const appCan = async (privilege: string, table: string) => {
    const [row] = await db.orm.em
      .fork()
      .execute<Array<{ ok: boolean }>>(`select has_table_privilege('wager_app', ?, ?) as ok`, [table, privilege]);
    return row!.ok;
  };

  const appCanColumn = async (privilege: string, table: string, column: string) => {
    const [row] = await db.orm.em
      .fork()
      .execute<Array<{ ok: boolean }>>(`select has_column_privilege('wager_app', ?, ?, ?) as ok`, [table, column, privilege]);
    return row!.ok;
  };

  test('o papel da aplicação tem só os privilégios necessários', async () => {
    expect(await appCan('INSERT', 'wallet_ledger_entries')).toBe(true);
    expect(await appCan('UPDATE', 'wallet_ledger_entries')).toBe(false);
    expect(await appCan('DELETE', 'wallet_ledger_entries')).toBe(false);
    expect(await appCan('TRUNCATE', 'wallet_ledger_entries')).toBe(false);
    // UPDATE só por coluna (Migration20261129150000_AppColumnPrivileges).
    expect(await appCan('UPDATE', 'wallets')).toBe(false);
    expect(await appCanColumn('UPDATE', 'wallets', 'balance')).toBe(true);
    expect(await appCanColumn('UPDATE', 'wallets', 'player_id')).toBe(false);
    expect(await appCanColumn('UPDATE', 'outbox_messages', 'published_at')).toBe(true);
    expect(await appCanColumn('UPDATE', 'outbox_messages', 'payload')).toBe(false);
    expect(await appCan('UPDATE', 'inbox_messages')).toBe(false);
    expect(await appCan('DELETE', 'wallets')).toBe(false);
  });

  test('down do contexto de trace remove só a coluna da outbox', async () => {
    const columns = async () =>
      (
        await db.orm.em
          .fork()
          .execute<Array<{ column_name: string }>>(
            `select column_name from information_schema.columns where table_name = 'outbox_messages' and column_name = 'trace_parent'`,
          )
      ).length;
    expect(await columns()).toBe(1);
    await db.orm.migrator.down();
    expect(await columns()).toBe(0);
    expect(await existingTables()).toEqual(TABLES);
  });

  test('down das partidas dobradas remove só o livro e os triggers dele', async () => {
    await db.orm.migrator.down();
    expect(await existingTables()).toEqual(BEFORE_JOURNAL);
    expect(await existingFunctions()).not.toContain('journal_require_balanced_pair');
  });

  test('down dos privilégios por coluna volta o UPDATE na tabela inteira', async () => {
    await db.orm.migrator.down();
    expect(await appCan('UPDATE', 'wallets')).toBe(true);
    expect(await appCan('UPDATE', 'outbox_messages')).toBe(true);
  });

  test('down da imutabilidade remove só os triggers de guarda', async () => {
    await db.orm.migrator.down();
    expect(await existingFunctions()).toEqual(['ledger_reject_mutation', 'wallets_require_matching_ledger']);
    expect(await appCan('SELECT', 'wallets')).toBe(true);
  });

  test('down de uma migration desfaz só a última (os GRANTs do papel)', async () => {
    await db.orm.migrator.down();
    expect(await appCan('SELECT', 'wallets')).toBe(false);
    expect(await existingTables()).toEqual(BEFORE_JOURNAL);
  });

  test('down da key por provedor volta a unicidade global', async () => {
    await db.orm.migrator.down();
    const constraints = await db.orm.em.fork().execute<Array<{ conname: string }>>(
      `select conname from pg_constraint where conname like 'wager_tx_%idempotency%' order by conname`,
    );
    expect(constraints.map((c) => c.conname)).toEqual(['wager_tx_idempotency_key_uq']);
  });

  test('down até o início desfaz tudo: sem tabelas nem funções', async () => {
    await db.orm.migrator.down({ to: 0 });
    expect(await existingTables()).toEqual([]);
    expect(await existingFunctions()).toEqual([]);
  });

  test('up depois do down recria o schema (reversível)', async () => {
    await db.orm.migrator.up();
    expect(await existingTables()).toEqual(TABLES);
  });
});
