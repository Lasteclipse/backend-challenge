import { MetricsRegistry, type Gauge } from './metrics-registry.ts';

/**
 * Métricas da aplicação, expostas em GET /metrics (formato Prometheus).
 * Cobrem o que o desafio pede: transações por status, duplicatas, retries,
 * DLQ, conflitos de lock, outbox lag e latência de processamento.
 *
 * Gauges de fonte externa (outbox pendente, profundidade da DLQ) são lidos na
 * hora da coleta, por funções registradas em `registerCollectors`.
 */
export const registry = new MetricsRegistry();

export const metrics = {
  /** Decisões (não conta replay). channel = http | sqs | worker. */
  transactions: registry.counter('wager_transactions_total', 'Transações decididas, por status e canal'),
  /** Replays de idempotência (mesma key, mesmo payload). */
  idempotentReplays: registry.counter('wager_idempotent_replays_total', 'Requisições repetidas respondidas com o resultado original'),
  idempotencyConflicts: registry.counter('wager_idempotency_conflicts_total', 'Mesma key com payload diferente'),
  /** Mensagens reentregues detectadas pela inbox. */
  inboxDuplicates: registry.counter('sqs_inbox_duplicates_total', 'Mensagens da fila já processadas (detectadas pela inbox)'),
  sqsMessages: registry.counter('sqs_messages_total', 'Mensagens da fila por resultado'),
  sqsRetries: registry.counter('sqs_transient_retries_total', 'Mensagens devolvidas à fila por erro transitório'),
  sqsDeadLettered: registry.counter('sqs_dead_lettered_total', 'Mensagens enviadas à DLQ por erro permanente'),
  lockConflicts: registry.counter('wallet_lock_conflicts_total', 'Falhas transitórias de concorrência (lock timeout, deadlock, version)'),
  lockWait: registry.histogram('wallet_lock_wait_seconds', 'Espera pelo lock da wallet (SELECT … FOR UPDATE)', [
    0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5,
  ]),
  processing: registry.histogram('wager_processing_duration_seconds', 'Latência de processamento de uma transação, por canal'),
  outboxPublished: registry.counter('outbox_published_total', 'Eventos publicados pela outbox'),
  outboxFailures: registry.counter('outbox_publish_failures_total', 'Falhas de publicação (reagendadas com backoff)'),
  referenceRetries: registry.counter('reference_retries_total', 'Novas tentativas de transações em PENDING_REFERENCE, por resultado'),
  authFailures: registry.counter('auth_failures_total', 'Requisições recusadas pela autenticação/autorização, por motivo'),
  reconciliationDivergences: registry.counter('reconciliation_divergences_total', 'Reconciliações que encontraram saldo divergente do ledger'),
  httpRequests: registry.counter('http_requests_total', 'Requisições HTTP por rota e status'),
  httpDuration: registry.histogram('http_request_duration_seconds', 'Duração das requisições HTTP'),
  collectorFailures: registry.counter('metrics_collector_failures_total', 'Leituras de gauge que falharam ou passaram do tempo, por coletor'),
};

type Collect = () => Promise<number>;
const collectors: { outboxPending?: Collect; outboxLagSeconds?: Collect; dlqDepth?: Collect } = {};

/**
 * Tempo máximo de cada leitura de fonte externa na coleta. Achado no teste de
 * indisponibilidade: com o SQS parado, a leitura da DLQ ficava pendurada e o
 * /metrics inteiro não respondia. O Prometheus perdia TODAS as métricas
 * justamente durante a queda (e o alerta que disparava era "réplica fora").
 * Agora a leitura que falha ou demora some só daquele gauge, conta em
 * metrics_collector_failures_total, e o resto do /metrics sai normalmente.
 */
export const COLLECT_TIMEOUT_MS = 1_000;

async function sample(name: string, collect: Collect | undefined): Promise<Array<{ value: number }>> {
  if (!collect) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      collect(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), COLLECT_TIMEOUT_MS);
      }),
    ]);
    return [{ value }];
  } catch {
    metrics.collectorFailures.inc({ collector: name });
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export const gauges: Record<'outboxPending' | 'outboxLag' | 'dlqDepth', Gauge> = {
  outboxPending: registry.gauge('outbox_pending_messages', 'Eventos aguardando publicação', () =>
    sample('outbox_pending', collectors.outboxPending),
  ),
  outboxLag: registry.gauge('outbox_lag_seconds', 'Idade do evento pendente mais antigo', () =>
    sample('outbox_lag', collectors.outboxLagSeconds),
  ),
  dlqDepth: registry.gauge('sqs_dead_letter_queue_messages', 'Mensagens na DLQ agora', () =>
    sample('dlq_depth', collectors.dlqDepth),
  ),
};

export function registerCollectors(c: typeof collectors): void {
  Object.assign(collectors, c);
}
