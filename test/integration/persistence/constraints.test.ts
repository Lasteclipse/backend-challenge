import { HouseAccount } from '../../../src/domain/ledger/journal-entry.ts';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { EntityManager } from '@mikro-orm/postgresql';
import { newId } from '../../../src/domain/shared/id.ts';
import { WagerTransactionKind as Kind } from '../../../src/domain/wagering/wager-transaction.ts';
import { FailureCode } from '../../../src/domain/wagering/failure-code.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { NOW, providerTx, repos, seedWallet } from '../support/seed.ts';

/**
 * Cada teste tenta quebrar uma garantia direto no SQL, contornando o domínio,
 * e confere que o próprio banco recusa — pela constraint certa.
 */

let db: TestDatabase;
let em: EntityManager;
beforeAll(async () => {
  db = await createTestDatabase('constraints');
  em = db.orm.em.fork();
});
afterAll(async () => {
  await db.destroy();
});

const run = (sql: string, params: unknown[] = []) => db.orm.em.fork().execute(sql, params);
/** Várias instruções numa única transação: o COMMIT dispara os triggers deferred. */
const inTransaction = (statements: Array<[string, unknown[]?]>) =>
  db.orm.em.fork().transactional(async (tem) => {
    for (const [sql, params] of statements) await tem.execute(sql, params ?? []);
  });

/** Wallet válida + uma BET processada com seu lançamento (versão 2). */
async function walletWithBet(initial = '100.00') {
  const seeded = await seedWallet(em, initial);
  const bet = providerTx(seeded.wallet, Kind.Bet, { amount: '25.00' });
  await db.orm.em.fork().transactional(async (tem) => {
    const r = repos(tem);
    const wallet = (await r.wallets.findById(seeded.walletId, { forUpdate: true }))!;
    const entry = wallet.debit(bet.money, bet.id, NOW);
    bet.markProcessed(undefined, NOW);
    await r.transactions.insert(bet, NOW);
    await r.wallets.saveBalance(wallet, 1);
    await r.ledger.insert(entry, HouseAccount.Wagering);
  });
  return { ...seeded, bet };
}

describe('wallets', () => {
  test('saldo negativo é recusado', async () => {
    const { walletId } = await seedWallet(em, '0.00');
    await expect(run(`update wallets set balance = -0.01, version = 2 where id = ?`, [walletId])).rejects.toThrow(
      /wallets_balance_check/,
    );
  });

  test('uma wallet por jogador e moeda', async () => {
    const { playerId } = await seedWallet(em, '0.00');
    await expect(
      run(`insert into wallets values (?, ?, 'BRL', 0, 1, now(), now())`, [newId(), playerId]),
    ).rejects.toThrow(/wallets_player_currency_uq/);
  });

  test('mesmo jogador pode ter wallet em outra moeda', async () => {
    const { playerId } = await seedWallet(em, '0.00');
    await run(`insert into wallets values (?, ?, 'USD', 0, 1, now(), now())`, [newId(), playerId]);
  });

  test('moeda fora do formato ISO-4217 é recusada', async () => {
    await expect(
      run(`insert into wallets values (?, 'p', 'br1', 0, 1, now(), now())`, [newId()]),
    ).rejects.toThrow(/wallets_currency_check/);
  });

  test('saldo inicial positivo sem lançamento de abertura falha no COMMIT', async () => {
    await expect(
      inTransaction([[`insert into wallets values (?, ?, 'BRL', 100, 1, now(), now())`, [newId(), `p-${newId()}`]]]),
    ).rejects.toThrow(/initial balance without an opening ledger entry/);
  });

  test('mudar saldo sem lançamento correspondente falha no COMMIT', async () => {
    const { walletId } = await seedWallet(em, '100.00');
    await expect(
      inTransaction([[`update wallets set balance = 50, version = 2 where id = ?`, [walletId]]]),
    ).rejects.toThrow(/has no matching ledger entry/);
  });

  test('mudar saldo sem subir a version falha no COMMIT', async () => {
    const { walletId } = await seedWallet(em, '100.00');
    await expect(inTransaction([[`update wallets set balance = 50 where id = ?`, [walletId]]])).rejects.toThrow(
      /without a single version increment/,
    );
  });

  test('subir a version sem mudar saldo falha no COMMIT', async () => {
    const { walletId } = await seedWallet(em, '100.00');
    await expect(inTransaction([[`update wallets set version = 2 where id = ?`, [walletId]]])).rejects.toThrow(
      /version changed without a balance change/,
    );
  });

  test('mudança de saldo com lançamento correto é aceita', async () => {
    const { walletId, wallet } = await walletWithBet('100.00');
    const [row] = await run(`select balance::text as balance, version from wallets where id = ?`, [walletId]);
    expect(row).toEqual({ balance: '75.00', version: 2 });
    expect(wallet.id).toBe(walletId);
  });
});

describe('wager_transactions', () => {
  test('mesma idempotency key é recusada', async () => {
    const { wallet } = await seedWallet(em, '0.00');
    const first = providerTx(wallet, Kind.Loss, { externalId: 'dup-1' });
    await repos(db.orm.em.fork()).transactions.insert(first, NOW);
    const sameKey = providerTx(wallet, Kind.Loss, { externalId: 'dup-1' });
    await expect(repos(db.orm.em.fork()).transactions.insert(sameKey, NOW)).rejects.toThrow(
      /wager_tx_provider_external_uq|wager_tx_provider_idempotency_key_uq/,
    );
  });

  test('mesma idempotency key com outro id externo também é recusada', async () => {
    const { wallet } = await seedWallet(em, '0.00');
    const a = providerTx(wallet, Kind.Loss);
    await repos(db.orm.em.fork()).transactions.insert(a, NOW);
    await expect(
      run(
        `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
           player_id, round_id, game_id, kind, amount, currency, status, created_at, updated_at)
         select ?, provider_id, 'other-ext', idempotency_key, payload_hash, wallet_id, player_id, round_id, game_id,
           kind, amount, currency, 'PENDING', now(), now() from wager_transactions where id = ?`,
        [newId(), a.id],
      ),
    ).rejects.toThrow(/wager_tx_provider_idempotency_key_uq/);
  });

  test('REJECTED sem failure_code é recusado', async () => {
    const { wallet } = await seedWallet(em, '0.00');
    const tx = providerTx(wallet, Kind.Loss);
    await repos(db.orm.em.fork()).transactions.insert(tx, NOW);
    await expect(run(`update wager_transactions set status = 'REJECTED' where id = ?`, [tx.id])).rejects.toThrow(
      /wager_tx_failure_code_ck/,
    );
  });

  test('PROCESSED sem processed_at é recusado', async () => {
    const { wallet } = await seedWallet(em, '0.00');
    const tx = providerTx(wallet, Kind.Loss);
    await repos(db.orm.em.fork()).transactions.insert(tx, NOW);
    await expect(run(`update wager_transactions set status = 'PROCESSED' where id = ?`, [tx.id])).rejects.toThrow(
      /wager_tx_processed_at_ck/,
    );
  });

  // Campos de negócio não aceitam UPDATE (trigger de imutabilidade): estes
  // CHECKs são provados com INSERT de uma cópia da linha com a coluna trocada.
  const cloneTx = (id: string, amountSql: string, referenceSql: string) =>
    run(
      `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id,
         player_id, round_id, game_id, kind, amount, currency, reference_external_transaction_id, status, created_at, updated_at)
       select gen_random_uuid(), provider_id, external_transaction_id || '-copy', idempotency_key || '-copy', payload_hash,
         wallet_id, player_id, round_id, game_id, kind, ${amountSql}, currency, ${referenceSql}, 'PENDING', now(), now()
         from wager_transactions where id = ?`,
      [id],
    );

  test('REFUND sem referência é recusado', async () => {
    const { wallet } = await seedWallet(em, '0.00');
    const tx = providerTx(wallet, Kind.Refund, { reference: 'bet-x' });
    await repos(db.orm.em.fork()).transactions.insert(tx, NOW);
    await expect(cloneTx(tx.id, 'amount', 'null')).rejects.toThrow(/wager_tx_reference_required_ck/);
  });

  test('BET com valor zero é recusada', async () => {
    const { wallet } = await seedWallet(em, '0.00');
    const tx = providerTx(wallet, Kind.Bet);
    await repos(db.orm.em.fork()).transactions.insert(tx, NOW);
    await expect(cloneTx(tx.id, '0', 'reference_external_transaction_id')).rejects.toThrow(/wager_tx_amount_ck/);
  });

  test('uma referência só pode ser revertida uma vez', async () => {
    const { wallet, bet } = await walletWithBet('100.00');
    const insertReversal = async (kind: Kind) => {
      const rev = providerTx(wallet, kind, { reference: bet.externalTransactionId, amount: '25.00' });
      rev.markProcessed(bet.id, NOW);
      await repos(db.orm.em.fork()).transactions.insert(rev, NOW);
    };
    await insertReversal(Kind.Refund);
    // Nem outro REFUND, nem um ROLLBACK da mesma BET.
    await expect(insertReversal(Kind.Refund)).rejects.toThrow(/wager_tx_single_reversal_uq/);
    await expect(insertReversal(Kind.Rollback)).rejects.toThrow(/wager_tx_single_reversal_uq/);
  });
});

describe('wager_transactions: imutabilidade (terceira revisão)', () => {
  test('transação PROCESSED não muda: nem valor, nem status, nem resultado', async () => {
    const { bet } = await walletWithBet('100.00');
    for (const set of [
      `amount = 1`,
      `status = 'REJECTED', failure_code = 'INSUFFICIENT_FUNDS', processed_at = null`,
      `updated_at = now()`,
      `observed_balance = 0`,
    ]) {
      await expect(run(`update wager_transactions set ${set} where id = ?`, [bet.id])).rejects.toThrow(/terminal/);
    }
  });

  test('transação REJECTED não pode ser "reaberta"', async () => {
    const { wallet } = await seedWallet(em, '0.00');
    const tx = providerTx(wallet, Kind.Bet, { amount: '5.00' });
    tx.reject(FailureCode.InsufficientFunds);
    await repos(db.orm.em.fork()).transactions.insert(tx, NOW);
    await expect(
      run(`update wager_transactions set status = 'PENDING', failure_code = null where id = ?`, [tx.id]),
    ).rejects.toThrow(/terminal/);
  });

  test('campos de negócio não mudam nem com a transação pendente', async () => {
    const { wallet } = await seedWallet(em, '0.00');
    const tx = providerTx(wallet, Kind.Refund, { reference: 'bet-x', amount: '5.00' });
    await repos(db.orm.em.fork()).transactions.insert(tx, NOW);
    for (const set of [`amount = 500`, `kind = 'ROLLBACK'`, `wallet_id = wallet_id`, `payload_hash = repeat('0', 64)`]) {
      const attempt = run(`update wager_transactions set ${set} where id = ?`, [tx.id]);
      if (set === 'wallet_id = wallet_id') await attempt; // sem mudança real: permitido
      else await expect(attempt).rejects.toThrow(/business fields are immutable/);
    }
    // Status, resultado e agendamento continuam evoluindo normalmente.
    await run(`update wager_transactions set status = 'PENDING_REFERENCE', reference_attempts = 1 where id = ?`, [tx.id]);
  });

  test('DELETE é recusado, até para o dono das tabelas', async () => {
    const { bet } = await walletWithBet('100.00');
    await expect(run(`delete from wager_transactions where id = ?`, [bet.id])).rejects.toThrow(/cannot be deleted/);
  });
});

describe('wallets: identidade imutável (terceira revisão)', () => {
  test('dono, moeda e criação não mudam; saldo e versão continuam evoluindo pelo fluxo normal', async () => {
    const { walletId } = await seedWallet(em, '0.00');
    for (const set of [`player_id = 'outro-jogador'`, `currency = 'USD'`, `created_at = now() - interval '1 day'`]) {
      await expect(run(`update wallets set ${set} where id = ?`, [walletId])).rejects.toThrow(/immutable/);
    }
    // updated_at sozinho pode mudar (o trigger deferred cuida de saldo e versão).
    await run(`update wallets set updated_at = now() where id = ?`, [walletId]);
  });

  test('DELETE de wallet é recusado, até para o dono das tabelas', async () => {
    const { walletId } = await seedWallet(em, '0.00');
    await expect(run(`delete from wallets where id = ?`, [walletId])).rejects.toThrow(/cannot be deleted/);
  });
});

describe('wallet_ledger_entries', () => {
  test('UPDATE é bloqueado (append-only)', async () => {
    const { walletId } = await seedWallet(em, '100.00');
    await expect(run(`update wallet_ledger_entries set amount = 1 where wallet_id = ?`, [walletId])).rejects.toThrow(
      /append-only/,
    );
  });

  test('DELETE é bloqueado', async () => {
    const { walletId } = await seedWallet(em, '100.00');
    await expect(run(`delete from wallet_ledger_entries where wallet_id = ?`, [walletId])).rejects.toThrow(
      /append-only/,
    );
  });

  test('TRUNCATE é bloqueado', async () => {
    await seedWallet(em, '100.00');
    await expect(run(`truncate wallet_ledger_entries cascade`)).rejects.toThrow(/append-only/);
  });

  const ledgerInsert = `insert into wallet_ledger_entries
      (id, wallet_id, transaction_id, wallet_version, direction, amount, currency, balance_before, balance_after, created_at)
    values (?, ?, ?, ?, ?, ?, ?, ?, ?, now())`;

  test('aritmética errada é recusada', async () => {
    const { walletId, opening } = await seedWallet(em, '100.00');
    await expect(
      run(ledgerInsert, [newId(), walletId, opening!.id, 9, 'DEBIT', 10, 'BRL', 100, 80]),
    ).rejects.toThrow(/ledger_arithmetic_ck/);
  });

  test('lançamento em moeda diferente da wallet é recusado', async () => {
    const { walletId, wallet } = await seedWallet(em, '100.00');
    const tx = providerTx(wallet, Kind.Win);
    await repos(db.orm.em.fork()).transactions.insert(tx, NOW);
    await expect(
      run(ledgerInsert, [newId(), walletId, tx.id, 2, 'CREDIT', 10, 'USD', 100, 110]),
    ).rejects.toThrow(/ledger_wallet_currency_fk/);
  });

  test('dois lançamentos para a mesma transação são recusados', async () => {
    const { walletId, opening } = await seedWallet(em, '100.00');
    await expect(
      run(ledgerInsert, [newId(), walletId, opening!.id, 2, 'CREDIT', 10, 'BRL', 100, 110]),
    ).rejects.toThrow(/ledger_one_entry_per_transaction_uq/);
  });

  test('dois lançamentos para a mesma versão da wallet são recusados', async () => {
    const { walletId, wallet } = await seedWallet(em, '100.00');
    const loss = providerTx(wallet, Kind.Win);
    await repos(db.orm.em.fork()).transactions.insert(loss, NOW);
    await expect(
      run(ledgerInsert, [newId(), walletId, loss.id, 1, 'CREDIT', 10, 'BRL', 100, 110]),
    ).rejects.toThrow(/ledger_one_entry_per_version_uq/);
  });

  test('valor zero ou saldo negativo no lançamento são recusados', async () => {
    const { walletId, wallet } = await seedWallet(em, '100.00');
    const tx = providerTx(wallet, Kind.Win);
    await repos(db.orm.em.fork()).transactions.insert(tx, NOW);
    await expect(run(ledgerInsert, [newId(), walletId, tx.id, 2, 'CREDIT', 0, 'BRL', 100, 100])).rejects.toThrow(
      /wallet_ledger_entries_amount_check/,
    );
    await expect(run(ledgerInsert, [newId(), walletId, tx.id, 2, 'DEBIT', 200, 'BRL', 100, -100])).rejects.toThrow(
      /wallet_ledger_entries_balance_after_check/,
    );
  });
});

describe('journal_postings: partidas dobradas no schema', () => {
  const posting = `insert into journal_postings
      (id, journal_entry_id, ledger_entry_id, transaction_id, account, currency, amount, created_at)
    values (gen_random_uuid(), ?, ?, ?, ?, 'BRL', ?, now())`;
  const ledgerRow = `insert into wallet_ledger_entries
      (id, wallet_id, transaction_id, wallet_version, direction, amount, currency, balance_before, balance_after, created_at)
    values (?, ?, ?, 2, 'CREDIT', 10, 'BRL', 100, 110, now())`;

  /** WIN pendente (sem lançamento ainda) para pendurar um lançamento à mão. */
  async function freshEntry() {
    const { walletId, wallet } = await seedWallet(em, '100.00');
    const tx = providerTx(wallet, Kind.Win);
    await repos(db.orm.em.fork()).transactions.insert(tx, NOW);
    return { walletId, txId: tx.id, entryId: newId() };
  }

  test('lançamento da wallet sem as duas pernas é recusado no COMMIT', async () => {
    const { walletId, txId, entryId } = await freshEntry();
    await expect(inTransaction([[ledgerRow, [entryId, walletId, txId]]])).rejects.toThrow(/exactly 2 balanced journal legs/);
  });

  test('pernas que não somam zero são recusadas', async () => {
    const { walletId, txId, entryId } = await freshEntry();
    await expect(
      inTransaction([
        [ledgerRow, [entryId, walletId, txId]],
        [posting, [entryId, entryId, txId, `wallet:${walletId}`, 10]],
        [posting, [entryId, entryId, txId, 'house:wagering', -9]],
      ]),
    ).rejects.toThrow(/exactly 2 balanced journal legs/);
  });

  test('perna da carteira diferente do lançamento é recusada (mesmo somando zero)', async () => {
    const { walletId, txId, entryId } = await freshEntry();
    await expect(
      inTransaction([
        [ledgerRow, [entryId, walletId, txId]],
        [posting, [entryId, entryId, txId, `wallet:${walletId}`, -10]],
        [posting, [entryId, entryId, txId, 'house:wagering', 10]],
      ]),
    ).rejects.toThrow(/wallet leg does not match/);
  });

  test('uma terceira perna pendurada depois é recusada', async () => {
    const { bet, walletId } = await walletWithBet('100.00');
    const [entry] = await run(`select id from wallet_ledger_entries where transaction_id = ?`, [bet.id]);
    const entryId = (entry as { id: string }).id;
    await expect(
      inTransaction([[posting, [entryId, entryId, bet.id, 'house:funding', 1]]]),
    ).rejects.toThrow(/exactly 2 balanced journal legs/);
    // e uma segunda perna na mesma conta, nem chega ao COMMIT
    await expect(run(posting, [entryId, entryId, bet.id, `wallet:${walletId}`, 1])).rejects.toThrow(
      /journal_one_leg_per_account_uq/,
    );
  });

  test('conta fora do formato e valor zero são recusados', async () => {
    const { bet } = await walletWithBet('100.00');
    await expect(run(posting, [bet.id, bet.id, bet.id, 'house:caixa2', 1])).rejects.toThrow(/journal_postings_account_check/);
    await expect(run(posting, [bet.id, bet.id, bet.id, 'house:funding', 0])).rejects.toThrow(/journal_postings_amount_check/);
  });

  test('postagens são append-only', async () => {
    await walletWithBet('100.00');
    await expect(run(`update journal_postings set amount = amount * 2`)).rejects.toThrow(/append-only/);
    await expect(run(`delete from journal_postings`)).rejects.toThrow(/append-only/);
    await expect(run(`truncate journal_postings`)).rejects.toThrow(/append-only/);
  });

  test('balancete: a soma de todas as postagens é zero e a conta das carteiras é o total dos saldos', async () => {
    await walletWithBet('100.00');
    const [row] = await run(
      `select (select sum(amount) from journal_postings where currency = 'BRL')::text as total,
              (select sum(amount) from journal_postings where currency = 'BRL' and account like 'wallet:%')::text as wallets,
              (select sum(balance) from wallets where currency = 'BRL')::text as stored`,
    );
    const r = row as { total: string; wallets: string; stored: string };
    expect(Number(r.total)).toBe(0);
    expect(r.wallets).toBe(r.stored);
  });
});
