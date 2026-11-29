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

describe('Papel da aplicação: registros imutáveis (terceira revisão)', () => {
  test('com UPDATE em wager_transactions, ainda não reescreve uma transação decidida', async () => {
    const app = buildApp(appOrm);
    const wallet = await newWallet(app, '100.00');
    const bet = await app.processWager.execute(command(wallet, 'BET', { amount: '10.00' }));
    expect(bet.status).toBe('PROCESSED');
    // status é coluna permitida ao papel: quem barra é o trigger (transação terminal).
    await expect(
      asApp(`update wager_transactions set updated_at = now() where id = '${bet.transactionId}'`),
    ).rejects.toThrow(/terminal/);
  });

  test('com UPDATE em wallets, não troca o dono nem a moeda', async () => {
    const app = buildApp(appOrm);
    const wallet = await newWallet(app, '0.00');
    // Duas barreiras: o papel não tem UPDATE nessas colunas, e o trigger (testado com o dono em constraints.test.ts) também recusa.
    await expect(asApp(`update wallets set player_id = 'outro' where id = '${wallet.id}'`)).rejects.toThrow(/permission denied/);
    await expect(asApp(`update wallets set currency = 'USD' where id = '${wallet.id}'`)).rejects.toThrow(/permission denied/);
  });
});

describe('Papel da aplicação: UPDATE só por coluna (quarta revisão)', () => {
  test.each([
    ['forjar o payload de um evento da outbox', `update outbox_messages set payload = '{"forjado":true}'`],
    ['trocar o tipo de um evento', `update outbox_messages set event_type = 'WalletBalanceChanged'`],
    ['mexer na inbox (reprocessar mensagem)', `update inbox_messages set message_id = message_id || '-x'`],
    ['trocar o dono da wallet', `update wallets set player_id = 'outro'`],
    ['trocar o valor de uma transação', `update wager_transactions set amount = 1`],
  ])('%s: permissão negada', async (_, sql) => {
    await expect(asApp(sql)).rejects.toThrow(/permission denied/);
  });

  test('o fluxo completo continua funcionando com o UPDATE restrito (lock, saldo, status, outbox)', async () => {
    const app = buildApp(appOrm);
    const wallet = await newWallet(app, '100.00');
    const bet = await app.processWager.execute(command(wallet, 'BET', { amount: '30.00' }));
    expect(bet.status).toBe('PROCESSED');
    // Pendente → resolvido: exercita o UPDATE de status e do agendamento.
    const refund = command(wallet, 'REFUND', { amount: '5.00', referenceExternalTransactionId: 'ainda-nao-chegou' });
    expect((await app.processWager.execute(refund)).status).toBe('PENDING_REFERENCE');
    const outboxIds = await asApp(`select id from outbox_messages limit 1`);
    await asApp(`update outbox_messages set published_at = now() where id = ?`, [(outboxIds[0] as { id: string }).id]);
    const { wallet: w } = await expectConsistent(appOrm, wallet.id);
    expect(w.balance.toJSON().amount).toBe('70.00');
  });
});

describe('Papel da aplicação: livro de partidas dobradas', () => {
  test.each([
    ['UPDATE', `update journal_postings set amount = amount`],
    ['DELETE', `delete from journal_postings`],
    ['TRUNCATE', `truncate journal_postings`],
  ])('%s nas postagens: permissão negada', async (_, sql) => {
    await expect(asApp(sql)).rejects.toThrow(/permission denied/);
  });
});
