import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';

const TABLES = ['inbox_messages', 'outbox_messages', 'wager_transactions', 'wallet_ledger_entries', 'wallets'];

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
    expect(applied.map((m) => m.name)).toEqual(['Migration20261128000000_InitialSchema']);
    expect(await existingTables()).toEqual(TABLES);
    expect(await existingFunctions()).toEqual(['ledger_reject_mutation', 'wallets_require_matching_ledger']);
  });

  test('rodar up de novo não aplica nada (idempotente)', async () => {
    expect(await db.orm.migrator.up()).toHaveLength(0);
  });

  test('down desfaz tudo: sem tabelas nem funções', async () => {
    await db.orm.migrator.down();
    expect(await existingTables()).toEqual([]);
    expect(await existingFunctions()).toEqual([]);
  });

  test('up depois do down recria o schema (reversível)', async () => {
    await db.orm.migrator.up();
    expect(await existingTables()).toEqual(TABLES);
  });
});
