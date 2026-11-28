/**
 * Processo independente usado pelo teste de múltiplas instâncias. Cada
 * processo tem seu próprio pool de conexões e seu próprio MikroORM: o único
 * ponto em comum entre eles é o PostgreSQL.
 *
 * Env: DB_URL, WALLET_ID, PLAYER_ID, WORKER, UNIQUE_BETS, SHARED_BETS
 * Saída: uma linha JSON com o resumo.
 */
import { MikroORM } from '@mikro-orm/postgresql';
import { buildOrmConfig } from '../../../src/infrastructure/persistence/mikro-orm.config.ts';
import { PgUnitOfWork } from '../../../src/infrastructure/persistence/pg-unit-of-work.ts';
import {
  ProcessWagerTransactionUseCase,
  type ProcessWagerCommand,
} from '../../../src/application/use-cases/process-wager-transaction.ts';

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`missing env ${name}`);
  return value;
};

const walletId = env('WALLET_ID');
const playerId = env('PLAYER_ID');
const worker = env('WORKER');
const uniqueBets = Number(env('UNIQUE_BETS'));
const sharedBets = Number(env('SHARED_BETS'));

const orm = await MikroORM.init(buildOrmConfig(env('DB_URL'), { pool: { min: 1, max: 10 } }));
const processWager = new ProcessWagerTransactionUseCase(new PgUnitOfWork(orm, { lockTimeoutMs: 15_000 }));

const bet = (externalTransactionId: string): ProcessWagerCommand => ({
  providerId: 'provider-a',
  externalTransactionId,
  idempotencyKey: `provider-a:${externalTransactionId}`,
  playerId,
  walletId,
  roundId: 'round-multi',
  gameId: 'fortune-chimp',
  kind: 'BET',
  money: { amount: '1.00', currency: 'BRL' },
});

const commands = [
  ...Array.from({ length: uniqueBets }, (_, i) => bet(`w${worker}-${i}`)),
  // As mesmas operações enviadas por todos os processos: só uma vez cada pode valer.
  ...Array.from({ length: sharedBets }, (_, i) => bet(`shared-${i}`)),
];

try {
  const results = await Promise.all(commands.map((c) => processWager.execute(c)));
  const summary = {
    worker,
    processed: results.filter((r) => r.status === 'PROCESSED' && !r.idempotentReplay).length,
    rejected: results.filter((r) => r.status === 'REJECTED' && !r.idempotentReplay).length,
    replays: results.filter((r) => r.idempotentReplay).length,
  };
  console.log(JSON.stringify(summary));
} finally {
  await orm.close(true);
}
