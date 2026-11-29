/**
 * Gera docker/grafana/dashboards/wagering.json (provisionado na subida do Grafana).
 * Um painel por pergunta que a operação faz: está processando? está lento?
 * algo travou? o dinheiro fecha?
 *
 * Uso: bun run scripts/build-dashboard.ts
 */
const DS = { type: 'prometheus', uid: 'prometheus' };

type Target = { expr: string; legend?: string };
let nextId = 1;

function panel(
  title: string,
  type: 'timeseries' | 'stat',
  grid: { x: number; y: number; w: number; h: number },
  targets: Target[],
  opts: { unit?: string; description?: string; thresholds?: Array<{ color: string; value: number | null }> } = {},
) {
  return {
    id: nextId++,
    title,
    description: opts.description,
    type,
    datasource: DS,
    gridPos: grid,
    targets: targets.map((t, i) => ({ refId: String.fromCharCode(65 + i), datasource: DS, expr: t.expr, legendFormat: t.legend ?? '' })),
    fieldConfig: {
      defaults: {
        unit: opts.unit ?? 'short',
        ...(opts.thresholds ? { thresholds: { mode: 'absolute', steps: opts.thresholds } } : {}),
        ...(type === 'stat' ? { color: { mode: 'thresholds' } } : {}),
      },
      overrides: [],
    },
    options:
      type === 'stat'
        ? { reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false }, colorMode: 'background', graphMode: 'none', textMode: 'value' }
        : { legend: { displayMode: 'list', placement: 'bottom' }, tooltip: { mode: 'multi' } },
  };
}

const okIfZero = [
  { color: 'green', value: null },
  { color: 'red', value: 1 },
];
const quantile = (q: number, metric: string, by = '') =>
  `histogram_quantile(${q}, sum by (le${by}) (rate(${metric}_bucket[1m])))`;

const panels = [
  // Linha 1: o dinheiro fecha? algo travou?
  panel('Divergências de reconciliação (10 min)', 'stat', { x: 0, y: 0, w: 6, h: 4 }, [
    { expr: 'sum(increase(reconciliation_divergences_total[10m])) or vector(0)' },
  ], { thresholds: okIfZero, description: 'Saldo materializado ≠ ledger, ou balancete de partidas dobradas que não fecha. Tem de ser 0.' }),
  panel('Mensagens na DLQ', 'stat', { x: 6, y: 0, w: 6, h: 4 }, [{ expr: 'max(sqs_dead_letter_queue_messages) or vector(0)' }], {
    thresholds: okIfZero,
  }),
  panel('Outbox lag', 'stat', { x: 12, y: 0, w: 6, h: 4 }, [{ expr: 'max(outbox_lag_seconds) or vector(0)' }], {
    unit: 's',
    thresholds: [
      { color: 'green', value: null },
      { color: 'yellow', value: 5 },
      { color: 'red', value: 30 },
    ],
  }),
  panel('Réplicas no ar', 'stat', { x: 18, y: 0, w: 6, h: 4 }, [{ expr: 'sum(up{job="wagering"})' }], {
    thresholds: [
      { color: 'red', value: null },
      { color: 'yellow', value: 2 },
      { color: 'green', value: 3 },
    ],
  }),

  // Linha 2: está processando? está lento?
  panel('Transações por status (req/s)', 'timeseries', { x: 0, y: 4, w: 12, h: 8 }, [
    { expr: 'sum by (status) (rate(wager_transactions_total[1m]))', legend: '{{status}}' },
  ], { unit: 'reqps' }),
  panel('Latência de processamento', 'timeseries', { x: 12, y: 4, w: 12, h: 8 }, [
    { expr: quantile(0.5, 'wager_processing_duration_seconds'), legend: 'p50' },
    { expr: quantile(0.95, 'wager_processing_duration_seconds'), legend: 'p95' },
    { expr: quantile(0.99, 'wager_processing_duration_seconds'), legend: 'p99' },
  ], { unit: 's' }),

  // Linha 3: concorrência
  panel('Espera pelo lock da wallet', 'timeseries', { x: 0, y: 12, w: 12, h: 8 }, [
    { expr: quantile(0.95, 'wallet_lock_wait_seconds'), legend: 'p95' },
    { expr: quantile(0.99, 'wallet_lock_wait_seconds'), legend: 'p99' },
  ], { unit: 's', description: 'Hot wallet aparece aqui antes de virar timeout. Detalhe por requisição: span wallet.lock no Jaeger.' }),
  panel('Conflitos de lock por motivo', 'timeseries', { x: 12, y: 12, w: 12, h: 8 }, [
    { expr: 'sum by (reason) (rate(wallet_lock_conflicts_total[1m]))', legend: '{{reason}}' },
  ], { unit: 'reqps' }),

  // Linha 4: idempotência e mensageria
  panel('Duplicatas detectadas', 'timeseries', { x: 0, y: 20, w: 12, h: 8 }, [
    { expr: 'sum by (channel) (rate(wager_idempotent_replays_total[1m]))', legend: 'replay {{channel}}' },
    { expr: 'sum(rate(sqs_inbox_duplicates_total[1m]))', legend: 'inbox (fila)' },
    { expr: 'sum by (channel) (rate(wager_idempotency_conflicts_total[1m]))', legend: 'conflito {{channel}}' },
  ], { unit: 'reqps' }),
  panel('Outbox: pendentes e publicados', 'timeseries', { x: 12, y: 20, w: 12, h: 8 }, [
    { expr: 'max(outbox_pending_messages)', legend: 'pendentes' },
    { expr: 'sum(rate(outbox_published_total[1m]))', legend: 'publicados/s' },
    { expr: 'sum(rate(outbox_publish_failures_total[1m]))', legend: 'falhas/s' },
  ]),
  panel('Fila: retentativas e DLQ', 'timeseries', { x: 0, y: 28, w: 12, h: 8 }, [
    { expr: 'sum(rate(sqs_transient_retries_total[1m]))', legend: 'retentativas' },
    { expr: 'sum by (code) (rate(sqs_dead_lettered_total[1m]))', legend: 'DLQ {{code}}' },
    { expr: 'sum by (result) (rate(reference_retries_total[1m]))', legend: 'pendência → {{result}}' },
  ], { unit: 'reqps' }),
  panel('HTTP por status', 'timeseries', { x: 12, y: 28, w: 12, h: 8 }, [
    { expr: 'sum by (status) (rate(http_requests_total[1m]))', legend: '{{status}}' },
  ], { unit: 'reqps' }),
];

const dashboard = {
  uid: 'wagering',
  title: 'Wagering Processor',
  tags: ['wagering'],
  timezone: 'browser',
  schemaVersion: 39,
  version: 1,
  refresh: '5s',
  time: { from: 'now-15m', to: 'now' },
  panels,
};

await Bun.write('docker/grafana/dashboards/wagering.json', JSON.stringify(dashboard, null, 2) + '\n');
console.log(`docker/grafana/dashboards/wagering.json gerado (${panels.length} painéis)`);

export {};
