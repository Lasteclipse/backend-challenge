import { HouseAccount } from '../../../src/domain/ledger/journal-entry.ts';
/**
 * Processo que trava a wallet, debita e grava tudo, mas NÃO faz COMMIT:
 * avisa "LOCKED" no stdout e fica parado, para o teste matá-lo com SIGKILL.
 * Simula uma instância que morre no meio da transação financeira.
 *
 * Env: DB_URL, WALLET_ID, PLAYER_ID
 */
import { MikroORM } from '@mikro-orm/postgresql';
import { Money } from '../../../src/domain/shared/money.ts';
import { computeWagerPayloadHash } from '../../../src/domain/wagering/payload-hash.ts';
import { WagerTransaction, WagerTransactionKind } from '../../../src/domain/wagering/wager-transaction.ts';
import { buildOrmConfig } from '../../../src/infrastructure/persistence/mikro-orm.config.ts';
import {
  PgLedgerRepository,
  PgWagerTransactionRepository,
  PgWalletRepository,
} from '../../../src/infrastructure/persistence/pg-repositories.ts';

const orm = await MikroORM.init(buildOrmConfig(process.env.DB_URL!, { pool: { min: 1, max: 1 } }));

await orm.em.fork().transactional(async (em) => {
  const wallets = new PgWalletRepository(em);
  const wallet = (await wallets.findById(process.env.WALLET_ID!, { forUpdate: true }))!;
  const money = Money.from({ amount: '60.00', currency: 'BRL' });
  const base = {
    providerId: 'provider-a',
    externalTransactionId: 'crashed-bet',
    playerId: process.env.PLAYER_ID!,
    walletId: wallet.id,
    roundId: 'round-crash',
    gameId: 'fortune-chimp',
    kind: WagerTransactionKind.Bet,
  };
  const bet = WagerTransaction.create({
    ...base,
    money,
    idempotencyKey: 'provider-a:crashed-bet',
    payloadHash: computeWagerPayloadHash({ ...base, money: money.toJSON() }),
    at: new Date(),
  });
  const versionBefore = wallet.version;
  const entry = wallet.debit(money, bet.id, new Date());
  bet.markProcessed(undefined, new Date());
  await new PgWagerTransactionRepository(em).insert(bet, new Date(), wallet.balance);
  await wallets.saveBalance(wallet, versionBefore);
  await new PgLedgerRepository(em).insert(entry, HouseAccount.Wagering);

  console.log('LOCKED');
  await new Promise(() => {}); // nunca termina: o teste mata o processo aqui
});
