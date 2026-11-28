import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { buildApp, expectConsistent, newWallet, statusCounts } from '../support/app.ts';

/**
 * Três processos Bun independentes (pools e ORMs separados, como três réplicas
 * da aplicação) disputando a mesma wallet ao mesmo tempo.
 */

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase('multi_process');
});
afterAll(async () => {
  await db.destroy();
});

const PROCESSES = 3;
const UNIQUE_BETS = 30;
const SHARED_BETS = 10;

describe('Múltiplas instâncias', () => {
  test('3 processos, 100 apostas distintas de 1.00 numa wallet com 50.00', async () => {
    const app = buildApp(db.orm);
    const wallet = await newWallet(app, '50.00');

    const children = Array.from({ length: PROCESSES }, (_, i) =>
      Bun.spawn(['bun', 'test/integration/support/wager-process.ts'], {
        env: {
          ...process.env,
          DB_URL: db.url,
          WALLET_ID: wallet.id,
          PLAYER_ID: wallet.playerId,
          WORKER: String(i),
          UNIQUE_BETS: String(UNIQUE_BETS),
          SHARED_BETS: String(SHARED_BETS),
        },
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    );

    const summaries = await Promise.all(
      children.map(async (child) => {
        const [out, err, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        if (code !== 0) throw new Error(`processo falhou (${code}): ${err}`);
        return JSON.parse(out.trim().split('\n').at(-1)!) as {
          processed: number;
          rejected: number;
          replays: number;
        };
      }),
    );

    // 3×30 apostas exclusivas + 10 compartilhadas (cada uma enviada pelos 3) = 100 operações distintas.
    const distinct = PROCESSES * UNIQUE_BETS + SHARED_BETS;
    const total = (k: 'processed' | 'rejected' | 'replays') => summaries.reduce((acc, s) => acc + s[k], 0);
    expect(total('processed')).toBe(50);
    expect(total('rejected')).toBe(distinct - 50);
    // Cada compartilhada chega 3 vezes: 1 decisão + 2 replays.
    expect(total('replays')).toBe(SHARED_BETS * (PROCESSES - 1));

    expect(await statusCounts(db.orm, wallet.id)).toEqual({ PROCESSED: 50, REJECTED: distinct - 50 });
    const { wallet: w } = await expectConsistent(db.orm, wallet.id);
    expect(w.balance.isZero()).toBe(true);
    expect(w.version).toBe(51);
  });
});
