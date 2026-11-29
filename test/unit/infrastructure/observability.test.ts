import { afterEach, describe, expect, test } from 'bun:test';
import { MetricsRegistry } from '../../../src/infrastructure/observability/metrics-registry.ts';
import { jsonLogger, logSink } from '../../../src/infrastructure/observability/logger.ts';

describe('Registro de métricas (formato Prometheus)', () => {
  test('contador com labels, ordenadas e escapadas', async () => {
    const r = new MetricsRegistry();
    const c = r.counter('wager_transactions_total', 'Transações');
    c.inc({ status: 'PROCESSED', channel: 'http' });
    c.inc({ channel: 'http', status: 'PROCESSED' }, 2); // mesma série, ordem diferente
    c.inc({ status: 'REJECTED', channel: 'sqs' });
    c.inc({ status: 'a"b\\c' });
    const text = await r.render();
    expect(text).toContain('# TYPE wager_transactions_total counter');
    expect(text).toContain('wager_transactions_total{channel="http",status="PROCESSED"} 3');
    expect(text).toContain('wager_transactions_total{channel="sqs",status="REJECTED"} 1');
    expect(text).toContain('wager_transactions_total{status="a\\"b\\\\c"} 1');
  });

  test('histograma: buckets cumulativos, +Inf, soma e contagem', async () => {
    const r = new MetricsRegistry();
    const h = r.histogram('lat_seconds', 'Latência', [0.1, 1]);
    h.observe(0.05);
    h.observe(0.5);
    h.observe(3);
    const text = await r.render();
    expect(text).toContain('lat_seconds_bucket{le="0.1"} 1');
    expect(text).toContain('lat_seconds_bucket{le="1"} 2');
    expect(text).toContain('lat_seconds_bucket{le="+Inf"} 3');
    expect(text).toContain('lat_seconds_sum 3.55');
    expect(text).toContain('lat_seconds_count 3');
  });

  test('gauge lido na hora da coleta; fonte com erro faz a série sumir (nunca repete valor velho)', async () => {
    const r = new MetricsRegistry();
    let fail = false;
    let value = 7;
    r.gauge('outbox_pending_messages', 'Pendentes', async () => {
      if (fail) throw new Error('db down');
      return [{ value }];
    });
    expect(await r.render()).toContain('outbox_pending_messages 7');
    value = 9;
    fail = true;
    // Sem a fonte, não há número: o 7 de antes não pode aparecer como se fosse atual.
    const during = await r.render();
    expect(during).not.toMatch(/^outbox_pending_messages \d/m);
    expect(during).toContain('# TYPE outbox_pending_messages gauge');
    fail = false;
    expect(await r.render()).toContain('outbox_pending_messages 9');
  });
});

describe('Log estruturado', () => {
  const original = logSink.write;
  afterEach(() => {
    logSink.write = original;
  });

  function capture(): Array<Record<string, unknown>> {
    const lines: Array<Record<string, unknown>> = [];
    logSink.write = (_level, line) => lines.push(JSON.parse(line));
    return lines;
  }

  test('uma linha JSON com nível, horário, instância e campos de correlação', () => {
    const lines = capture();
    jsonLogger.info('wager request handled', { correlationId: 'c-1', transactionId: 't-1', walletId: 'w-1', providerId: 'p' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'info',
      msg: 'wager request handled',
      correlationId: 'c-1',
      transactionId: 't-1',
      walletId: 'w-1',
      providerId: 'p',
    });
    expect(typeof lines[0]!.time).toBe('string');
    expect(typeof lines[0]!.instance).toBe('string');
  });

  test('campos financeiros e pessoais são redigidos mesmo se passados por engano', () => {
    const lines = capture();
    jsonLogger.warn('oops', { amount: '25.00', balance: '975.00', playerId: 'p-1', payload: '{...}', walletId: 'w-1' });
    expect(lines[0]).toMatchObject({
      amount: '[redacted]',
      balance: '[redacted]',
      playerId: '[redacted]',
      payload: '[redacted]',
      walletId: 'w-1',
    });
  });

  test('campos indefinidos não aparecem', () => {
    const lines = capture();
    jsonLogger.info('x', { failureCode: undefined });
    expect('failureCode' in lines[0]!).toBe(false);
  });
});
