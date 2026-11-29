/**
 * Teste de carga contra a stack em execução (docker compose up): HTTP via
 * nginx, 3 réplicas, PostgreSQL e LocalStack reais.
 *
 *   docker compose run --rm tools bun run test:load
 *
 * Cenários:
 *   A. distribuído — muitas carteiras, mistura de BET, WIN e reenvios (replay);
 *   B. hot wallet  — todos os usuários virtuais na MESMA carteira (pior caso do lock).
 *
 * Mede: throughput, latência p50/p95/p99, taxa de erro, conflitos de
 * concorrência e espera de lock (somando o /metrics de cada réplica), outbox lag
 * durante a carga e o tempo para a outbox esvaziar depois.
 * No fim confere a correção: toda carteira reconcilia com o ledger.
 *
 * Variáveis: BASE_URL, LOAD_CONCURRENCY, LOAD_DURATION_S, LOAD_WALLETS, HOT_DURATION_S, APP_HOST
 */
import { lookup } from 'node:dns/promises';
import { cpus, totalmem } from 'node:os';
import { authHeader } from './support/auth.ts';

const BASE_URL = process.env.BASE_URL ?? 'http://nginx';
const APP_HOST = process.env.APP_HOST ?? 'app';
const CONCURRENCY = Number(process.env.LOAD_CONCURRENCY ?? 50);
const DURATION_S = Number(process.env.LOAD_DURATION_S ?? 30);
const WALLETS = Number(process.env.LOAD_WALLETS ?? 200);
const HOT_DURATION_S = Number(process.env.HOT_DURATION_S ?? 15);
const RUN = Date.now().toString(36);

type Sample = { ms: number; status: number; kind: string };

// ------------------------------------------------------------------ HTTP

/** Operação (abre carteiras, reconcilia) e o provedor que envia as apostas. */
const OPERATOR = 'backoffice';
const PROVIDER = 'provider-a';

async function post(path: string, body: unknown, headers: Record<string, string> = {}, as = PROVIDER) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(await authHeader(as)), ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

async function createWallet(i: number, amount: string) {
  const playerId = `load-${RUN}-${i}`;
  const res = await post('/wallets', { playerId, initialBalance: { amount, currency: 'BRL' } }, {}, OPERATOR);
  if (res.status !== 201) throw new Error(`criação de carteira falhou: ${res.status}`);
  return { id: res.body.id as string, playerId };
}

let seq = 0;
function wagerBody(w: { id: string; playerId: string }, kind: string, amount: string) {
  const ext = `${RUN}-${++seq}`;
  return {
    key: `${PROVIDER}:${ext}`,
    body: {
      providerId: PROVIDER,
      externalTransactionId: ext,
      playerId: w.playerId,
      walletId: w.id,
      roundId: `round-${seq % 1000}`,
      gameId: 'load-game',
      kind,
      money: { amount, currency: 'BRL' },
    },
  };
}

async function timed(kind: string, fn: () => Promise<{ status: number }>): Promise<Sample> {
  const started = performance.now();
  try {
    const { status } = await fn();
    return { ms: performance.now() - started, status, kind };
  } catch {
    return { ms: performance.now() - started, status: 0, kind }; // erro de rede
  }
}

// --------------------------------------------------------------- métricas

/** Soma uma série (todas as labels, ou só as que contêm `match`) no texto do Prometheus. */
function sumSeries(text: string, name: string, match = ''): number {
  return text
    .split('\n')
    .filter((l) => (l.startsWith(`${name}{`) || l.startsWith(`${name} `)) && l.includes(match))
    .reduce((acc, l) => acc + Number(l.split(' ').at(-1)), 0);
}

/** Buckets cumulativos de um histograma (soma de todas as séries). */
function buckets(text: string, name: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const l of text.split('\n')) {
    const m = new RegExp(`^${name}_bucket\\{.*le="([^"]+)"\\} (\\S+)$`).exec(l);
    if (!m) continue;
    const le = m[1] === '+Inf' ? Infinity : Number(m[1]);
    out.set(le, (out.get(le) ?? 0) + Number(m[2]));
  }
  return out;
}

/** Percentil aproximado de um histograma: limite superior do bucket que alcança q. */
function histogramQuantile(diff: Map<number, number>, q: number): number | undefined {
  const sorted = [...diff.entries()].sort((a, b) => a[0] - b[0]);
  const total = sorted.at(-1)?.[1] ?? 0;
  if (total === 0) return undefined;
  return sorted.find(([, c]) => c >= q * total)?.[0];
}

/**
 * /metrics de uma réplica, direto pela rede interna: o nginx não expõe /metrics.
 * Falha alto em vez de devolver texto vazio: uma métrica que não pôde ser lida
 * não pode virar "0" no relatório.
 */
async function scrapeMetrics(host: string): Promise<string> {
  const res = await fetch(`http://${host}:3000/metrics`);
  if (!res.ok) throw new Error(`/metrics em ${host} respondeu ${res.status}`);
  return res.text();
}

/** /metrics de cada réplica, direto (o nginx distribuiria entre elas). */
async function scrapeReplicas(): Promise<string> {
  const ips = (await lookup(APP_HOST, { all: true })).map((a) => a.address);
  const texts = await Promise.all(ips.map((ip) => scrapeMetrics(ip)));
  return texts.join('\n');
}

function diffBuckets(a: Map<number, number>, b: Map<number, number>) {
  return new Map([...b.entries()].map(([le, v]) => [le, v - (a.get(le) ?? 0)]));
}

// --------------------------------------------------------------- execução

function percentile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
}

async function runScenario(
  name: string,
  durationS: number,
  next: () => { kind: string; send: () => Promise<{ status: number }> },
) {
  const before = await scrapeReplicas();
  const samples: Sample[] = [];
  const lagSamples: number[] = [];
  const pendingSamples: number[] = [];
  const samplerErrors: string[] = [];
  const deadline = Date.now() + durationS * 1000;

  // Amostra o outbox lag enquanto a carga roda.
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      try {
        // Gauges da outbox vêm do banco: iguais em todas as réplicas, basta uma.
        const t = await scrapeMetrics(APP_HOST);
        lagSamples.push(sumSeries(t, 'outbox_lag_seconds'));
        pendingSamples.push(sumSeries(t, 'outbox_pending_messages'));
      } catch (err) {
        samplerErrors.push(String(err));
      }
      await Bun.sleep(500);
    }
  })();

  const started = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (Date.now() < deadline) {
        const op = next();
        samples.push(await timed(op.kind, op.send));
      }
    }),
  );
  const elapsedS = (performance.now() - started) / 1000;
  sampling = false;
  await sampler;
  if (pendingSamples.length === 0) {
    throw new Error(`nenhuma amostra da outbox foi lida: ${samplerErrors[0] ?? 'sem erro registrado'}`);
  }

  // Quanto tempo a outbox leva para esvaziar depois da carga.
  const drainStart = performance.now();
  let drained = false;
  while (performance.now() - drainStart < 60_000) {
    const t = await scrapeMetrics(APP_HOST);
    if (sumSeries(t, 'outbox_pending_messages') === 0) {
      drained = true;
      break;
    }
    await Bun.sleep(250);
  }
  const drainS = (performance.now() - drainStart) / 1000;
  const after = await scrapeReplicas();

  const latencies = samples.map((s) => s.ms).sort((a, b) => a - b);
  const byStatus = new Map<number, number>();
  for (const s of samples) byStatus.set(s.status, (byStatus.get(s.status) ?? 0) + 1);
  const errors = samples.filter((s) => s.status === 0 || s.status >= 500).length;
  const lockWaitDiff = diffBuckets(buckets(before, 'wallet_lock_wait_seconds'), buckets(after, 'wallet_lock_wait_seconds'));

  return {
    name,
    requests: samples.length,
    elapsedS,
    throughput: samples.length / elapsedS,
    p50: percentile(latencies, 0.5),
    p95: percentile(latencies, 0.95),
    p99: percentile(latencies, 0.99),
    max: latencies.at(-1) ?? 0,
    errors,
    errorRate: errors / Math.max(1, samples.length),
    byStatus: Object.fromEntries([...byStatus.entries()].sort()),
    lockConflicts: sumSeries(after, 'wallet_lock_conflicts_total') - sumSeries(before, 'wallet_lock_conflicts_total'),
    lockWaitP95: histogramQuantile(lockWaitDiff, 0.95),
    lockWaitP99: histogramQuantile(lockWaitDiff, 0.99),
    replays:
      sumSeries(after, 'wager_idempotent_replays_total') - sumSeries(before, 'wager_idempotent_replays_total'),
    outboxLagMaxS: Math.max(0, ...lagSamples),
    outboxLagP95S: percentile([...lagSamples].sort((a, b) => a - b), 0.95),
    outboxPendingMax: Math.max(0, ...pendingSamples),
    outboxDrainS: drained ? drainS : Number.NaN,
  };
}

async function main() {
  const replicas = (await lookup(APP_HOST, { all: true })).length;
  console.error(`preparando ${WALLETS} carteiras…`);
  const wallets: Array<{ id: string; playerId: string }> = [];
  for (let i = 0; i < WALLETS; i += 20) {
    wallets.push(...(await Promise.all(Array.from({ length: Math.min(20, WALLETS - i) }, (_, j) => createWallet(i + j, '100000.00')))));
  }
  const hot = await createWallet(WALLETS + 1, '1000000.00');

  // Cenário A: 75% BET nova, 15% WIN nova, 10% reenvio de uma BET já enviada (replay).
  const sent: Array<{ key: string; body: unknown }> = [];
  console.error(`cenário A: ${CONCURRENCY} usuários virtuais por ${DURATION_S}s…`);
  const a = await runScenario('A. distribuído', DURATION_S, () => {
    const r = Math.random();
    if (r < 0.1 && sent.length > 0) {
      const prev = sent[Math.floor(Math.random() * sent.length)]!;
      return { kind: 'replay', send: () => post('/wagering/transactions', prev.body, { 'Idempotency-Key': prev.key }) };
    }
    const w = wallets[Math.floor(Math.random() * wallets.length)]!;
    const kind = r < 0.85 ? 'BET' : 'WIN';
    const op = wagerBody(w, kind, kind === 'BET' ? '1.00' : '1.50');
    if (kind === 'BET' && sent.length < 5_000) sent.push(op);
    return { kind, send: () => post('/wagering/transactions', op.body, { 'Idempotency-Key': op.key }) };
  });

  console.error(`cenário B: ${CONCURRENCY} usuários virtuais na mesma carteira por ${HOT_DURATION_S}s…`);
  const b = await runScenario('B. hot wallet', HOT_DURATION_S, () => {
    const op = wagerBody(hot, 'BET', '1.00');
    return { kind: 'BET', send: () => post('/wagering/transactions', op.body, { 'Idempotency-Key': op.key }) };
  });

  console.error('conferindo a correção: reconciliação de todas as carteiras…');
  let inconsistent = 0;
  for (const w of [...wallets, hot]) {
    const r = await post(`/wallets/${w.id}/reconciliation`, {}, {}, OPERATOR);
    if (r.status !== 200 || r.body.consistent !== true) inconsistent += 1;
  }

  const fmt = (n: number | undefined, d = 1) => (n === undefined || Number.isNaN(n) ? '—' : n.toFixed(d));
  const ms = (s: number | undefined) => (s === undefined ? '—' : s === Infinity ? '> 5000' : (s * 1000).toFixed(0));
  const rows = [a, b];
  const report = [
    `## Resultado (${new Date().toISOString()})`,
    '',
    `Ambiente: ${replicas} réplicas da app atrás do nginx; gerador de carga em container na mesma rede Docker; ${cpus().length} CPUs e ${(totalmem() / 2 ** 30).toFixed(1)} GiB visíveis no container; ${CONCURRENCY} usuários virtuais (cada um envia a próxima requisição assim que recebe a resposta).`,
    '',
    '| Métrica | ' + rows.map((r) => r.name).join(' | ') + ' |',
    '|---|' + rows.map(() => '---').join('|') + '|',
    `| Duração | ${rows.map((r) => `${fmt(r.elapsedS)} s`).join(' | ')} |`,
    `| Requisições | ${rows.map((r) => r.requests).join(' | ')} |`,
    `| Throughput | ${rows.map((r) => `${fmt(r.throughput)} req/s`).join(' | ')} |`,
    `| Latência p50 | ${rows.map((r) => `${fmt(r.p50)} ms`).join(' | ')} |`,
    `| Latência p95 | ${rows.map((r) => `${fmt(r.p95)} ms`).join(' | ')} |`,
    `| Latência p99 | ${rows.map((r) => `${fmt(r.p99)} ms`).join(' | ')} |`,
    `| Latência máxima | ${rows.map((r) => `${fmt(r.max)} ms`).join(' | ')} |`,
    `| Taxa de erro (5xx ou rede) | ${rows.map((r) => `${fmt(r.errorRate * 100, 2)}% (${r.errors})`).join(' | ')} |`,
    `| Respostas por status | ${rows.map((r) => Object.entries(r.byStatus).map(([s, n]) => `${s}: ${n}`).join(', ')).join(' | ')} |`,
    `| Replays de idempotência | ${rows.map((r) => r.replays).join(' | ')} |`,
    `| Conflitos de concorrência (lock timeout, deadlock, version) | ${rows.map((r) => r.lockConflicts).join(' | ')} |`,
    `| Espera pelo lock da wallet p95 / p99 | ${rows.map((r) => `≤ ${ms(r.lockWaitP95)} / ≤ ${ms(r.lockWaitP99)} ms`).join(' | ')} |`,
    `| Outbox: pendentes no pico | ${rows.map((r) => r.outboxPendingMax).join(' | ')} |`,
    `| Outbox lag p95 / máximo | ${rows.map((r) => `${fmt(r.outboxLagP95S, 2)} / ${fmt(r.outboxLagMaxS, 2)} s`).join(' | ')} |`,
    `| Outbox: tempo para esvaziar após a carga | ${rows.map((r) => `${fmt(r.outboxDrainS)} s`).join(' | ')} |`,
    '',
    `Correção depois da carga: ${WALLETS + 1 - inconsistent}/${WALLETS + 1} carteiras reconciliam com o ledger (${inconsistent} divergentes).`,
  ].join('\n');
  console.log(report);
  if (inconsistent > 0) process.exit(1);
}

await main();
