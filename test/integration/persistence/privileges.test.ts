import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildOrmConfig } from '../../../src/infrastructure/persistence/mikro-orm.config.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { buildApp, command, expectConsistent, newWallet } from '../support/app.ts';

/**
 * A aplicação conecta como `wager_app` (privilégio mínimo). Aqui, conectado
 * com esse papel, tentamos contornar as garantias do schema — tudo deve ser
 * recusado pelo próprio PostgreSQL, antes mesmo dos triggers.
 */

let db: TestDatabase;
let appOrm: MikroORM;
beforeAll(async () => {
  db = await createTestDatabase('privileges');
  const url = new URL(db.url);
  url.username = 'wager_app';
  url.password = 'wager_app';
  appOrm = await MikroORM.init(buildOrmConfig(url.toString(), { pool: { min: 1, max: 5 } }));
});
afterAll(async () => {
  await appOrm.close(true);
  await db.destroy();
});

const asApp = (sql: string, params: unknown[] = []) => appOrm.em.fork().execute(sql, params);

describe('Papel da aplicação (wager_app)', () => {
  test('o fluxo normal funciona com o privilégio mínimo', async () => {
    const app = buildApp(appOrm);
    const wallet = await newWallet(app, '100.00');
    const bet = command(wallet, 'BET', { amount: '25.00' });
    expect((await app.processWager.execute(bet)).status).toBe('PROCESSED');
    expect((await app.processWager.execute(bet)).idempotentReplay).toBe(true);
    await expectConsistent(appOrm, wallet.id);
  });

  test('não é superusuário nem dono das tabelas', async () => {
    const [row] = await asApp(
      `select rolsuper, (select tableowner from pg_tables where tablename = 'wallets') as owner
         from pg_roles where rolname = current_user`,
    );
    expect(row).toMatchObject({ rolsuper: false });
    expect((row as { owner: string }).owner).not.toBe('wager_app');
  });

  test.each([
    ['UPDATE no ledger', `update wallet_ledger_entries set amount = amount`],
    ['DELETE no ledger', `delete from wallet_ledger_entries`],
    ['TRUNCATE no ledger', `truncate wallet_ledger_entries`],
    ['DELETE de wallet', `delete from wallets`],
    ['DELETE de transação', `delete from wager_transactions`],
    ['DELETE na inbox', `delete from inbox_messages`],
  ])('%s: permissão negada', async (_, sql) => {
    await expect(asApp(sql)).rejects.toThrow(/permission denied/);
  });

  test.each([
    ['desligar triggers da sessão', `set session_replication_role = replica`],
    ['remover o trigger do ledger', `drop trigger ledger_no_update_delete on wallet_ledger_entries`],
    ['desabilitar triggers', `alter table wallets disable trigger all`],
    ['remover a constraint de saldo', `alter table wallets drop constraint wallets_balance_check`],
  ])('%s: recusado', async (_, sql) => {
    await expect(asApp(sql)).rejects.toThrow(/permission denied|must be owner|must be superuser/);
  });

  test('mesmo com UPDATE em wallets, mudar saldo sem lançamento continua barrado no COMMIT', async () => {
    const app = buildApp(appOrm);
    const wallet = await newWallet(app, '100.00');
    await expect(
      appOrm.em.fork().transactional(async (em) => {
        await em.execute(`update wallets set balance = 1000, version = version + 1 where id = ?`, [wallet.id]);
      }),
    ).rejects.toThrow(/no matching ledger entry/);
  });
});
