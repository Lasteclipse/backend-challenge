import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';

/**
 * API HTTP de ponta a ponta: a aplicação Nest real, ouvindo numa porta,
 * contra um PostgreSQL real. Nenhum mock.
 */

let db: TestDatabase;
let app: INestApplication;
let base: string;

beforeAll(async () => {
  db = await createTestDatabase('http');
  // A configuração do ORM lê DATABASE_URL ao carregar o módulo: define antes do import.
  process.env.DATABASE_URL = db.url;
  process.env.WORKERS_ENABLED = 'false'; // a fila tem testes próprios; aqui só a API
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('../../../src/app.module.ts');
  const { applyHttpHardening } = await import('../../../src/interfaces/http/http-hardening.ts');
  const nest = await NestFactory.create<NestExpressApplication>(AppModule, { logger: false });
  applyHttpHardening(nest); // igual ao main.ts
  app = nest;
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as { port: number };
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  await app?.close();
  await db.destroy();
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
}

let seq = 0;
async function createWallet(amount = '100.00') {
  const playerId = `player-http-${Date.now()}-${++seq}`;
  const res = await call('POST', '/wallets', { playerId, initialBalance: { amount, currency: 'BRL' } });
  expect(res.status).toBe(201);
  return res.body as { id: string; playerId: string };
}

function wager(wallet: { id: string; playerId: string }, kind: string, over: Record<string, unknown> = {}) {
  const externalTransactionId = (over.externalTransactionId as string) ?? `http-tx-${Date.now()}-${++seq}`;
  return {
    body: {
      providerId: 'provider-a',
      externalTransactionId,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: 'round-987',
      gameId: 'fortune-chimp',
      kind,
      money: { amount: '25.00', currency: 'BRL' },
      ...over,
    },
    key: `provider-a:${externalTransactionId}`,
  };
}

const submit = (w: { body: unknown; key: string }) =>
  call('POST', '/wagering/transactions', w.body, { 'Idempotency-Key': w.key });

describe('POST /wallets', () => {
  test('201 com o formato do contrato', async () => {
    const res = await call('POST', '/wallets', {
      playerId: `p-${Date.now()}`,
      initialBalance: { amount: '1000.00', currency: 'BRL' },
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ balance: { amount: '1000.00', currency: 'BRL' }, version: 1 });
    expect(res.body.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('wallet duplicada: 409', async () => {
    const w = await createWallet();
    const res = await call('POST', '/wallets', { playerId: w.playerId, initialBalance: { amount: '1.00', currency: 'BRL' } });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('WALLET_ALREADY_EXISTS');
  });

  test.each([
    ['amount como number', { playerId: 'p', initialBalance: { amount: 10, currency: 'BRL' } }, 'INVALID_ARGUMENT'],
    ['notação científica', { playerId: 'p', initialBalance: { amount: '1e5', currency: 'BRL' } }, 'INVALID_MONEY'],
    ['moeda inválida', { playerId: 'p', initialBalance: { amount: '1.00', currency: 'real' } }, 'INVALID_CURRENCY'],
    ['sem playerId', { initialBalance: { amount: '1.00', currency: 'BRL' } }, 'INVALID_ARGUMENT'],
  ])('%s: 400', async (_, body, code) => {
    const res = await call('POST', '/wallets', body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(code);
  });

  test('JSON malformado: 400', async () => {
    const res = await call('POST', '/wallets', '{"playerId": ');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_REQUEST');
  });
});

describe('POST /wagering/transactions', () => {
  test('processada: 200 com transactionId, status, saldo e idempotentReplay=false', async () => {
    const w = await createWallet('1000.00');
    const res = await submit(wager(w, 'BET'));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'PROCESSED', balance: { amount: '975.00', currency: 'BRL' }, idempotentReplay: false });
  });

  test('replay: mesma resposta e mesmo status HTTP, com idempotentReplay=true', async () => {
    const w = await createWallet('100.00');
    const bet = wager(w, 'BET');
    const first = await submit(bet);
    const again = await submit(bet);
    expect(again.status).toBe(first.status);
    expect(again.body).toEqual({ ...first.body, idempotentReplay: true });
  });

  test('mesma key com payload diferente: 409, não replay', async () => {
    const w = await createWallet('100.00');
    const bet = wager(w, 'BET');
    const first = await submit(bet);
    const res = await submit({ ...bet, body: { ...bet.body, money: { amount: '26.00', currency: 'BRL' } } });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', existingTransactionId: first.body.transactionId });
  });

  test('regra de negócio: 422 com failureCode; replay também 422', async () => {
    const w = await createWallet('10.00');
    const bet = wager(w, 'BET', { money: { amount: '50.00', currency: 'BRL' } });
    const res = await submit(bet);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS', balance: { amount: '10.00' } });
    expect((await submit(bet)).status).toBe(422);
  });

  test('referência ausente: 202 PENDING_REFERENCE', async () => {
    const w = await createWallet('100.00');
    const res = await submit(wager(w, 'ROLLBACK', { referenceExternalTransactionId: 'not-yet' }));
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('PENDING_REFERENCE');
  });

  test('sem Idempotency-Key: 400', async () => {
    const w = await createWallet();
    const res = await call('POST', '/wagering/transactions', wager(w, 'BET').body);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('Idempotency-Key');
  });

  test('walletId que não é UUID: 400 (nunca 500)', async () => {
    const w = await createWallet();
    const res = await submit(wager(w, 'BET', { walletId: 'abc' }));
    expect(res.status).toBe(400);
  });

  test('wallet inexistente: 404', async () => {
    const w = await createWallet();
    const res = await submit(wager(w, 'BET', { walletId: '01900000-0000-7000-8000-000000000000' }));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('WALLET_NOT_FOUND');
  });

  test.each([
    ['OPENING submetido de fora', { kind: 'OPENING' }],
    ['kind desconhecido', { kind: 'JACKPOT' }],
    ['valor como number', { money: { amount: 25, currency: 'BRL' } }],
    ['valor com 3 casas', { money: { amount: '25.001', currency: 'BRL' } }],
    ['REFUND sem referência', { kind: 'REFUND' }],
  ])('%s: 400', async (_, over) => {
    const w = await createWallet();
    expect((await submit(wager(w, 'BET', over))).status).toBe(400);
  });
});

describe('Consultas', () => {
  test('GET /wallets/:id', async () => {
    const w = await createWallet('100.00');
    await submit(wager(w, 'BET'));
    const res = await call('GET', `/wallets/${w.id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: w.id, balance: { amount: '75.00' }, version: 2, currency: 'BRL' });
  });

  test('GET /wallets/:id com id inválido ou inexistente: 400 / 404', async () => {
    expect((await call('GET', '/wallets/abc')).status).toBe(400);
    expect((await call('GET', '/wallets/01900000-0000-7000-8000-000000000000')).status).toBe(404);
  });

  test('ledger paginado por cursor opaco, sem repetir nem pular', async () => {
    const w = await createWallet('100.00');
    for (let i = 0; i < 5; i++) await submit(wager(w, 'WIN', { money: { amount: `${i + 1}.00`, currency: 'BRL' } }));
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const qs: string = cursor ? `?limit=2&cursor=${cursor}` : '?limit=2';
      const res = await call('GET', `/wallets/${w.id}/ledger${qs}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((e: { money: { amount: string } }) => e.money.amount));
      cursor = res.body.nextCursor;
      if (cursor) expect(cursor).not.toMatch(/^\d+$/); // opaco: não é a versão crua
    } while (cursor);
    expect(seen).toEqual(['100.00', '1.00', '2.00', '3.00', '4.00', '5.00']);
  });

  test.each([
    ['cursor inválido', '?cursor=bad'],
    ['limit zero', '?limit=0'],
    ['limit acima do máximo', '?limit=500'],
    ['limit não numérico', '?limit=abc'],
  ])('ledger com %s: 400', async (_, qs) => {
    const w = await createWallet();
    expect((await call('GET', `/wallets/${w.id}/ledger${qs}`)).status).toBe(400);
  });

  test('GET da transação por id e por provider + id externo', async () => {
    const w = await createWallet('100.00');
    const bet = wager(w, 'BET');
    const { body } = await submit(bet);
    const byId = await call('GET', `/wagering/transactions/${body.transactionId}`);
    expect(byId.status).toBe(200);
    expect(byId.body).toMatchObject({ id: body.transactionId, kind: 'BET', status: 'PROCESSED', money: { amount: '25.00' } });
    const byProvider = await call('GET', `/providers/provider-a/wagering/transactions/${bet.body.externalTransactionId}`);
    expect(byProvider.body.id).toBe(body.transactionId);
    expect((await call('GET', '/providers/provider-b/wagering/transactions/nope')).status).toBe(404);
  });
});

describe('Reconciliação', () => {
  test('wallet íntegra: consistent=true, diferença zero', async () => {
    const w = await createWallet('100.00');
    await submit(wager(w, 'BET'));
    const res = await call('POST', `/wallets/${w.id}/reconciliation`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      walletId: w.id,
      storedBalance: { amount: '75.00', currency: 'BRL' },
      calculatedBalance: { amount: '75.00', currency: 'BRL' },
      difference: { amount: '0.00', currency: 'BRL' },
      consistent: true,
      checkedEntries: 2,
    });
  });

  test('divergência é sinalizada e NÃO corrigida', async () => {
    const w = await createWallet('100.00');
    // Corrompe o saldo por fora, desligando os triggers da sessão (só um superusuário consegue).
    await db.orm.em.fork().transactional(async (em) => {
      await em.execute(`set local session_replication_role = replica`);
      await em.execute(`update wallets set balance = 130 where id = ?`, [w.id]);
    });
    const res = await call('POST', `/wallets/${w.id}/reconciliation`);
    expect(res.body).toMatchObject({
      consistent: false,
      storedBalance: { amount: '130.00' },
      calculatedBalance: { amount: '100.00' },
      difference: { amount: '30.00' },
    });
    // Continua divergente: nada foi "consertado" em silêncio.
    expect((await call('GET', `/wallets/${w.id}`)).body.balance.amount).toBe('130.00');
  });
});

describe('Observabilidade', () => {
  test('X-Correlation-Id: ecoa o recebido e chega aos eventos da outbox', async () => {
    const w = await createWallet('100.00');
    const bet = wager(w, 'BET');
    const res = await fetch(`${base}/wagering/transactions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': bet.key, 'X-Correlation-Id': 'trace-abc-123' },
      body: JSON.stringify(bet.body),
    });
    expect(res.headers.get('x-correlation-id')).toBe('trace-abc-123');
    const rows = await db.orm.em
      .fork()
      .execute<Array<{ event_type: string }>>(`select event_type from outbox_messages where payload->>'correlationId' = 'trace-abc-123'`);
    expect(rows.map((r) => r.event_type).sort()).toEqual(['WagerTransactionProcessed', 'WalletBalanceChanged']);
  });

  test('sem header (ou com valor inseguro), gera um correlationId novo', async () => {
    const plain = await fetch(`${base}/health/live`);
    expect(plain.headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/);
    const unsafe = await fetch(`${base}/health/live`, { headers: { 'X-Correlation-Id': 'x'.repeat(500) } });
    expect(unsafe.headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('log da requisição tem os ids de correlação e nenhum valor financeiro', async () => {
    const { logSink } = await import('../../../src/infrastructure/observability/logger.ts');
    const original = logSink.write;
    const lines: string[] = [];
    logSink.write = (_l, line) => lines.push(line);
    try {
      const w = await createWallet('100.00');
      await submit(wager(w, 'BET', { money: { amount: '37.45', currency: 'BRL' } }));
    } finally {
      logSink.write = original;
    }
    const handled = lines.map((l) => JSON.parse(l)).find((l) => l.msg === 'wager request handled');
    expect(handled).toMatchObject({ status: 'PROCESSED', kind: 'BET', providerId: 'provider-a' });
    expect(handled.correlationId).toBeString();
    expect(handled.transactionId).toBeString();
    expect(handled.walletId).toBeString();
    const all = lines.join('\n');
    expect(all).not.toContain('37.45');
    expect(all).not.toContain('62.55'); // saldo depois
    expect(all).not.toContain('player-http');
  });

  test('/metrics reflete transações, replays, conflitos e requisições por rota', async () => {
    const w = await createWallet('100.00');
    const bet = wager(w, 'BET');
    await submit(bet);
    await submit(bet); // replay
    await submit({ ...bet, body: { ...bet.body, money: { amount: '1.00', currency: 'BRL' } } }); // conflito
    await submit(wager(w, 'BET', { money: { amount: '500.00', currency: 'BRL' } })); // rejeitada

    const res = await fetch(`${base}/metrics`);
    expect(res.headers.get('content-type')).toContain('text/plain');
    const text = await res.text();
    const value = (series: string) => {
      const line = text.split('\n').find((l) => l.startsWith(`${series} `));
      return line ? Number(line.split(' ').at(-1)) : 0;
    };
    expect(value('wager_transactions_total{channel="http",status="PROCESSED"}')).toBeGreaterThanOrEqual(1);
    expect(value('wager_transactions_total{channel="http",status="REJECTED"}')).toBeGreaterThanOrEqual(1);
    expect(value('wager_idempotent_replays_total{channel="http"}')).toBeGreaterThanOrEqual(1);
    expect(value('wager_idempotency_conflicts_total{channel="http"}')).toBeGreaterThanOrEqual(1);
    expect(value('http_requests_total{method="POST",route="/wagering/transactions",status="409"}')).toBeGreaterThanOrEqual(1);
    expect(text).toContain('wallet_lock_wait_seconds_bucket');
    expect(text).toContain('wager_processing_duration_seconds_count{channel="http"}');
    expect(text).toMatch(/outbox_pending_messages \d+/);
    expect(text).toMatch(/outbox_lag_seconds [\d.]+/);
  });

  test('reconciliação divergente incrementa a métrica', async () => {
    const before = await (await fetch(`${base}/metrics`)).text();
    const count = (t: string) => Number(/reconciliation_divergences_total (\d+)/.exec(t)?.[1] ?? 0);
    const w = await createWallet('100.00');
    await db.orm.em.fork().transactional(async (em) => {
      await em.execute(`set local session_replication_role = replica`);
      await em.execute(`update wallets set balance = 99 where id = ?`, [w.id]);
    });
    await call('POST', `/wallets/${w.id}/reconciliation`);
    const after = await (await fetch(`${base}/metrics`)).text();
    expect(count(after)).toBe(count(before) + 1);
  });
});

describe('Health', () => {
  test('/health/live responde sem autenticação', async () => {
    const res = await call('GET', '/health/live');
    expect(res.status).toBe(200);
  });

  test('rota inexistente: 404 com o mesmo formato de erro', async () => {
    const res = await call('GET', '/nao-existe');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ROUTE_NOT_FOUND');
  });
});

describe('Segurança HTTP (quarta revisão)', () => {
  async function newWalletVia() {
    const r = await call('POST', '/wallets', {
      playerId: `sec-${crypto.randomUUID()}`,
      initialBalance: { amount: '50.00', currency: 'BRL' },
    });
    expect(r.status).toBe(201);
    return r.body as { id: string; playerId: string };
  }

  test('não anuncia a tecnologia e não deixa saldo em cache', async () => {
    const w = await newWalletVia();
    for (const path of [`/wallets/${w.id}`, `/wallets/${w.id}/ledger`, '/health/live', '/rota-inexistente']) {
      const r = await call('GET', path);
      expect(r.headers.get('x-powered-by')).toBeNull();
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('cache-control')).toBe('no-store');
    }
  });

  test.each([
    // [nome, valor no JSON, o mesmo valor já codificado na URL]
    ['NUL', 'a\u0000b', 'a%00b'],
    ['quebra de linha', 'a\nb', 'a%0Ab'],
    ['surrogate solto', 'a\ud800b', 'a%ED%A0%80b'],
    ['byte UTF-8 inválido', 'a\ud800b', 'a%FFb'],
  ])('identificador com %s é 400, nunca 500 (nem chega ao banco)', async (_, bad, inUrl) => {
    const created = await call('POST', '/wallets', { playerId: bad, initialBalance: { amount: '1.00', currency: 'BRL' } });
    expect(created.status).toBe(400);

    const w = await newWalletVia();
    for (const field of ['providerId', 'externalTransactionId', 'roundId', 'gameId', 'playerId']) {
      const body = {
        providerId: 'p', externalTransactionId: `x-${crypto.randomUUID()}`, playerId: w.playerId, walletId: w.id,
        roundId: 'r', gameId: 'g', kind: 'BET', money: { amount: '1.00', currency: 'BRL' }, [field]: bad,
      };
      const r = await call('POST', '/wagering/transactions', body, { 'Idempotency-Key': `p:${crypto.randomUUID()}` });
      expect({ field, status: r.status }).toEqual({ field, status: 400 });
    }
    const lookup = await call('GET', `/providers/${inUrl}/wagering/transactions/x`);
    expect(lookup.status).toBe(400);
    // Nada foi debitado.
    expect((await call('GET', `/wallets/${w.id}`)).body.balance.amount).toBe('50.00');
  });
});
