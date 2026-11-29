import { InMemorySpanExporter, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { initTracing } from '../../../src/infrastructure/observability/tracing.ts';

/**
 * Tracing real (o mesmo SDK da aplicação), exportando para a memória em vez do
 * Jaeger. Registrado uma vez por processo de teste; cada teste filtra pelos
 * próprios trace ids.
 */
let exporter: InMemorySpanExporter | undefined;

export function testTracing(): InMemorySpanExporter {
  if (!exporter) {
    exporter = new InMemorySpanExporter();
    initTracing({ processor: new SimpleSpanProcessor({ exporter }), instanceId: 'test' });
  }
  return exporter;
}

export function spansOfTrace(traceId: string): ReadableSpan[] {
  return testTracing()
    .getFinishedSpans()
    .filter((s) => s.spanContext().traceId === traceId);
}

/** traceparent W3C com ids novos, como um cliente que já tem trace mandaria. */
export function newTraceparent(): { traceparent: string; traceId: string; parentSpanId: string } {
  const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const traceId = hex(16);
  const parentSpanId = hex(8);
  return { traceparent: `00-${traceId}-${parentSpanId}-01`, traceId, parentSpanId };
}
