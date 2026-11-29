import { afterEach, describe, expect, test } from 'bun:test';
import { COLLECT_TIMEOUT_MS, registerCollectors, registry } from '../../../src/infrastructure/observability/metrics.ts';

afterEach(() => registerCollectors({ outboxPending: undefined, outboxLagSeconds: undefined, dlqDepth: undefined }));

const failures = (text: string, collector: string) =>
  Number(new RegExp(`metrics_collector_failures_total\\{collector="${collector}"\\} (\\d+)`).exec(text)?.[1] ?? 0);

describe('coleta de gauges de fontes externas', () => {
  test('fonte pendurada (SQS parado) não trava o /metrics: o gauge some, o resto sai, e a falha é contada', async () => {
    const before = failures(await registry.render(), 'dlq_depth');
    registerCollectors({
      dlqDepth: () => new Promise<number>(() => {}), // nunca responde
      outboxPending: async () => 7,
    });
    const started = performance.now();
    const text = await registry.render();
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(COLLECT_TIMEOUT_MS + 500);
    expect(text).toContain('outbox_pending_messages 7');
    expect(text).not.toMatch(/^sqs_dead_letter_queue_messages \d/m);
    expect(text).toContain('wager_transactions_total'); // contadores continuam saindo
    expect(failures(text, 'dlq_depth') - before).toBe(1);
  });

  test('fonte com erro (banco fora) também não derruba a coleta', async () => {
    registerCollectors({ outboxPending: async () => Promise.reject(new Error('connection refused')) });
    const text = await registry.render();
    expect(text).not.toMatch(/^outbox_pending_messages \d/m);
    expect(failures(text, 'outbox_pending')).toBeGreaterThan(0);
  });
});
