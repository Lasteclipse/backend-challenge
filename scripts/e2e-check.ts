/**
 * Verificação de ponta a ponta dos opcionais, na stack real:
 * Keycloak (tokens e regras de acesso pelo nginx), partidas dobradas
 * (balancete), OpenTelemetry/Jaeger (traces, inclusive pela outbox e pela
 * fila), Prometheus (alvos e regras) e Grafana (painel e datasources).
 *
 * Uso: docker compose run --rm tools bun run test:e2e
 * Sai com código 1 se qualquer checagem falhar.
 */
import { GetQueueUrlCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { createSqsClient } from '../src/infrastructure/messaging/sqs.client.ts';
import { bearer } from './support/auth.ts';

const API = process.env.BASE_URL ?? 'http://nginx';
const JAEGER = process.env.JAEGER_URL ?? 'http://jaeger:16686';
const PROMETHEUS = process.env.PROMETHEUS_URL ?? 'http://prometheus:9090';
const GRAFANA = process.env.GRAFANA_URL ?? 'http://grafana:3000';
const TOKEN_URL = process.env.KEYCLOAK_TOKEN_URL ?? 'http://keycloak:8080/realms/wagering/protocol/openid-connect/token';
const RUN = `e2e-${Date.now()}`;

const results: Array<{ check: string; ok: boolean; detail?: string }> = [];
async function check(name: string, fn: () => Promise<string | void>) {
  try {
    const detail = await fn();
    results.push({ check: name, ok: true, ...(detail ? { detail } : {}) });
  } catch (err) {
    results.push({ check: name, ok: false, detail: err instanceof Error ? err.message : String(err) });
  }
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

async function api(method: string, path: string, as: string | undefined, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(as ? { authorization: `Bearer ${await bearer(as)}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: Record<string, any> | undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, body: json };
}

/** Espera uma condição (traces e métricas chegam com atraso de segundos). */
async function eventually<T>(fn: () => Promise<T>, accept: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  for (;;) {
    last = await fn();
    if (accept(last)) return last;
    if (Date.now() > deadline) return last;
    await Bun.sleep(1000);
  }
}

const newTraceparent = () => {
  const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const traceId = hex(16);
  return { traceId, traceparent: `00-${traceId}-${hex(8)}-01` };
};

type JaegerSpan = { operationName: string; references?: Array<{ traceID: string }> };
async function jaegerTrace(traceId: string): Promise<JaegerSpan[]> {
  const res = await fetch(`${JAEGER}/api/traces/${traceId}`);
  if (!res.ok) return [];
  const body = (await res.json()) as { data?: Array<{ spans: JaegerSpan[] }> };
  return body.data?.[0]?.spans ?? [];
}

// ------------------------------------------------------------------ Keycloak
await check('Keycloak: emite token para provider-a, provider-b e backoffice; recusa segredo errado', async () => {
  for (const c of ['provider-a', 'provider-b', 'backoffice']) await bearer(c);
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'provider-a', client_secret: 'errado' }),
  });
  assert(res.status === 401, `segredo errado deu ${res.status}`);
});

// ------------------------------------------------------------- autenticação
let wallet: { id: string; playerId: string } | undefined;
await check('Sem token: 401; health aberto', async () => {
  assert((await api('GET', '/ledger/trial-balance', undefined)).status === 401, 'sem token não deu 401');
  assert((await api('GET', '/health/ready', undefined)).status === 200, 'health exigiu token');
});
await check('Provedor não abre carteira (403); operador abre (201)', async () => {
  const body = { playerId: `${RUN}-player`, initialBalance: { amount: '100.00', currency: 'BRL' } };
  assert((await api('POST', '/wallets', 'provider-a', body)).status === 403, 'provedor abriu carteira');
  const r = await api('POST', '/wallets', 'backoffice', body);
  assert(r.status === 201, `operador: ${r.status}`);
  wallet = r.body as { id: string; playerId: string };
});

const bet = (providerId: string, ext: string) => ({
  providerId,
  externalTransactionId: ext,
  playerId: wallet!.playerId,
  walletId: wallet!.id,
  roundId: `${RUN}-round`,
  gameId: 'e2e',
  kind: 'BET',
  money: { amount: '10.00', currency: 'BRL' },
});

let httpTrace = newTraceparent();
let transactionId = '';
await check('provider-a aposta (200) com traceparent e recebe X-Trace-Id do mesmo trace', async () => {
  const ext = `${RUN}-bet-1`;
  const r = await api('POST', '/wagering/transactions', 'provider-a', bet('provider-a', ext), {
    'Idempotency-Key': `provider-a:${ext}`,
    traceparent: httpTrace.traceparent,
  });
  assert(r.status === 200, `aposta: ${r.status} ${JSON.stringify(r.body)}`);
  assert(r.headers.get('x-trace-id') === httpTrace.traceId, `X-Trace-Id ${r.headers.get('x-trace-id')}`);
  transactionId = String(r.body?.transactionId);
});
await check('provider-a não age como provider-b (403) e nada é debitado', async () => {
  const ext = `${RUN}-forged`;
  const r = await api('POST', '/wagering/transactions', 'provider-a', bet('provider-b', ext), { 'Idempotency-Key': `provider-b:${ext}` });
  assert(r.status === 403 && r.body?.error?.code === 'PROVIDER_MISMATCH', `forjado: ${r.status}`);
  const w = await api('GET', `/wallets/${wallet!.id}`, 'backoffice');
  assert(w.body?.balance?.amount === '90.00', `saldo ${w.body?.balance?.amount}`);
});
await check('provider-b não enxerga a transação do provider-a (404); operador sim', async () => {
  assert((await api('GET', `/wagering/transactions/${transactionId}`, 'provider-b')).status === 404, 'vazou para provider-b');
  assert((await api('GET', `/wagering/transactions/${transactionId}`, 'backoffice')).status === 200, 'operador não viu');
});

// --------------------------------------------------------- partidas dobradas
await check('Partidas dobradas: balancete soma zero e conta das carteiras = total dos saldos', async () => {
  const r = await api('GET', '/ledger/trial-balance?currency=BRL', 'backoffice');
  assert(r.status === 200, `balancete: ${r.status}`);
  assert(r.body?.consistent === true && r.body?.total?.amount === '0.00', JSON.stringify(r.body));
  const rec = await api('POST', `/wallets/${wallet!.id}/reconciliation`, 'backoffice', {});
  assert(rec.body?.consistent === true && rec.body?.doubleEntry?.consistent === true, JSON.stringify(rec.body));
  return `contas: ${Object.keys(r.body.accounts).join(', ')}`;
});

// ------------------------------------------------------------ traces (Jaeger)
await check('Jaeger: trace da aposta com requisição, transação SQL e espera pelo lock', async () => {
  const spans = await eventually(() => jaegerTrace(httpTrace.traceId), (s) => s.some((x) => x.operationName === 'wallet.lock'));
  const names = new Set(spans.map((s) => s.operationName));
  for (const n of ['POST /wagering/transactions', 'db.transaction', 'wallet.lock']) assert(names.has(n), `falta ${n}: ${[...names]}`);
  return `${spans.length} spans`;
});
await check('Jaeger: publicação da outbox ligada (link) ao trace da aposta', async () => {
  const found = await eventually(
    async () => {
      const res = await fetch(`${JAEGER}/api/traces?service=wagering-processor&operation=outbox.publish&lookback=10m&limit=200`);
      const body = (await res.json()) as { data?: Array<{ spans: JaegerSpan[] }> };
      return (body.data ?? []).some((t) => t.spans.some((s) => s.references?.some((r) => r.traceID === httpTrace.traceId)));
    },
    (ok) => ok,
  );
  assert(found, 'nenhum outbox.publish com link para o trace da aposta');
});
await check('Jaeger: mensagem da fila com traceparent continua o trace no consumo', async () => {
  const sqs = createSqsClient();
  const queueUrl = (await sqs.send(new GetQueueUrlCommand({ QueueName: 'wager-transactions.fifo' }))).QueueUrl!;
  const t = newTraceparent();
  const ext = `${RUN}-sqs-1`;
  await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageGroupId: wallet!.id,
      MessageDeduplicationId: ext,
      MessageBody: JSON.stringify({
        messageId: `${RUN}-msg-1`,
        type: 'WagerTransactionRequested',
        occurredAt: new Date().toISOString(),
        data: { ...bet('provider-a', ext), idempotencyKey: `provider-a:${ext}` },
      }),
      MessageAttributes: { traceparent: { DataType: 'String', StringValue: t.traceparent } },
    }),
  );
  const spans = await eventually(() => jaegerTrace(t.traceId), (s) => s.some((x) => x.operationName === 'wallet.lock'));
  const names = new Set(spans.map((s) => s.operationName));
  assert(names.has('sqs.consume wager-transactions') && names.has('wallet.lock'), `spans: ${[...names]}`);
});

// --------------------------------------------------------------- Prometheus
await check('Prometheus: coleta as 3 réplicas', async () => {
  const body = await eventually(
    async () => (await (await fetch(`${PROMETHEUS}/api/v1/targets?state=active`)).json()) as any,
    (b) => b.data.activeTargets.filter((t: any) => t.labels.job === 'wagering' && t.health === 'up').length >= 3,
  );
  const up = body.data.activeTargets.filter((t: any) => t.labels.job === 'wagering' && t.health === 'up').length;
  assert(up >= 3, `${up} réplicas up`);
  return `${up} réplicas up`;
});
await check('Prometheus: métricas da aposta chegaram e as 6 regras de alerta estão carregadas', async () => {
  const q = await eventually(
    async () => (await (await fetch(`${PROMETHEUS}/api/v1/query?query=${encodeURIComponent('sum(wager_transactions_total)')}`)).json()) as any,
    (b) => Number(b.data.result[0]?.value[1] ?? 0) > 0,
  );
  assert(Number(q.data.result[0]?.value[1] ?? 0) > 0, 'wager_transactions_total vazio');
  const rules = (await (await fetch(`${PROMETHEUS}/api/v1/rules`)).json()) as any;
  const names = rules.data.groups.flatMap((g: any) => g.rules.map((r: any) => r.name));
  assert(names.length === 6, `regras: ${names}`);
  const critical = rules.data.groups
    .flatMap((g: any) => g.rules)
    .filter((r: any) => r.labels?.severity === 'critical' && r.state === 'firing');
  assert(critical.length === 0, `alerta crítico disparado: ${critical.map((r: any) => r.name)}`);
});

// ------------------------------------------------- pools de conexão separados
await check('PostgreSQL: API e workers em pools separados (application_name), workers no limite', async () => {
  const { SQL } = await import('bun');
  const db = new SQL(process.env.CHAOS_DB_URL ?? 'postgres://wager:wager@postgres:5432/wager');
  try {
    const rows: Array<{ application_name: string; n: number }> = await db`
      select application_name, count(*)::int as n from pg_stat_activity
       where usename = 'wager_app' group by 1 order by 1`;
    const by: Record<string, number> = Object.fromEntries(rows.map((r) => [r.application_name, r.n]));
    const api = by['wagering-api'] ?? 0;
    const workers = by['wagering-workers'] ?? 0;
    assert(api >= 1 && workers >= 1, `pools: ${JSON.stringify(by)}`);
    const limit = 3 * Number(process.env.WORKER_DB_POOL_SIZE ?? 4);
    assert(workers <= limit, `workers com ${workers} conexões (limite ${limit})`);
    return JSON.stringify(by);
  } finally {
    await db.close();
  }
});

// ------------------------------------------------------------------ Grafana
await check('Grafana: painel provisionado e datasources saudáveis', async () => {
  const auth = { authorization: `Basic ${Buffer.from('admin:admin').toString('base64')}` };
  const search = (await (await fetch(`${GRAFANA}/api/search?query=Wagering`, { headers: auth })).json()) as any[];
  assert(search.some((d) => d.uid === 'wagering'), 'painel não encontrado');
  const dash = (await (await fetch(`${GRAFANA}/api/dashboards/uid/wagering`, { headers: auth })).json()) as any;
  const prom = (await (await fetch(`${GRAFANA}/api/datasources/uid/prometheus/health`, { headers: auth })).json()) as any;
  assert(prom.status === 'OK', `datasource prometheus: ${JSON.stringify(prom)}`);
  // O datasource Jaeger não tem /health: consulta o Jaeger ATRAVÉS do Grafana (proxy do datasource).
  const services = (await (await fetch(`${GRAFANA}/api/datasources/proxy/uid/jaeger/api/services`, { headers: auth })).json()) as any;
  assert(services.data?.includes('wagering-processor'), `Jaeger pelo Grafana: ${JSON.stringify(services)}`);
  return `${dash.dashboard.panels.length} painéis`;
});

// ------------------------------------------------------------------- relatório
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'OK   ' : 'FALHA'} ${r.check}${r.detail ? ` — ${r.detail}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} checagens passaram`);
if (failed.length) process.exit(1);
