import {
  ROOT_CONTEXT,
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Link,
  type Span,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator, suppressTracing } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  TracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';

/**
 * Traces com OpenTelemetry (diferencial opcional do enunciado, seção 12).
 *
 * Instrumentação manual, nos pontos que explicam para onde vai o tempo de uma
 * operação: requisição HTTP, transação SQL, espera pelo lock da wallet,
 * consumo de mensagem SQS, publicação da outbox e retentativa de pendência.
 * O contexto (W3C `traceparent`) atravessa HTTP, a fila e a outbox, então a
 * requisição e a publicação do evento, mesmo em outra réplica e segundos
 * depois, aparecem ligadas.
 *
 * Desligado por padrão: sem OTEL_EXPORTER_OTLP_ENDPOINT, a API do OTel é no-op
 * (custo desprezível). Os spans NUNCA levam valores, saldos nem playerId, pela
 * mesma regra dos logs.
 */

export const SERVICE_NAME = 'wagering-processor';
const tracer = () => trace.getTracer(SERVICE_NAME);

let provider: TracerProvider | undefined;

/** Liga o envio de traces (OTLP/HTTP, ex.: Jaeger em http://jaeger:4318). Idempotente. */
export function initTracing(options: { endpoint?: string; instanceId?: string; exporter?: SpanExporter; processor?: SpanProcessor } = {}): boolean {
  if (provider) return true;
  const endpoint = options.endpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint && !options.exporter && !options.processor) return false;

  const processor =
    options.processor ??
    new BatchSpanProcessor({
      exporter: options.exporter ?? new OTLPTraceExporter({ url: `${endpoint}/v1/traces` }),
      scheduledDelayMillis: 1000,
    });
  provider = new TracerProvider({
    // Registra sempre, mesmo que o traceparent recebido diga "não amostrado"
    // (flag 00): quem decide o que fica registrado é o serviço, não o cliente.
    sampler: new AlwaysOnSampler(),
    resource: resourceFromAttributes({
      'service.name': SERVICE_NAME,
      'service.instance.id': options.instanceId ?? process.env.HOSTNAME ?? 'local',
    }),
    spanProcessors: [processor],
  });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  trace.setGlobalTracerProvider(provider);
  return true;
}

/**
 * Envia o que estiver no buffer. Usado no shutdown da aplicação: só esvazia,
 * NÃO desliga o provider, que é global do processo (desligar quebraria o
 * tracing de qualquer outra instância no mesmo processo, como nos testes).
 */
export async function flushTracing(): Promise<void> {
  await provider?.forceFlush();
}

/** Roda `fn` dentro de um span filho do contexto atual; erro marca o span e é relançado. */
export async function withSpan<T>(
  name: string,
  options: { kind?: SpanKind; attributes?: Attributes; parent?: Context; links?: Link[] },
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer().startActiveSpan(
    name,
    { kind: options.kind ?? SpanKind.INTERNAL, attributes: options.attributes, links: options.links },
    options.parent ?? context.active(),
    async (span) => {
      try {
        return await fn(span);
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error)?.name });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}

/**
 * Roda `fn` sem gerar spans. Para os loops de polling (outbox, pendências):
 * uma consulta vazia a cada poucos milissegundos, em cada réplica, encheria o
 * Jaeger de ruído. Quando há trabalho, o span nasce como raiz (ROOT_CONTEXT),
 * fora da supressão.
 */
export function untraced<T>(fn: () => Promise<T>): Promise<T> {
  return context.with(suppressTracing(context.active()), fn);
}

/** Contexto vindo de fora (header HTTP, atributo de mensagem). Sem `traceparent` válido, é a raiz. */
export function extractContext(carrier: Record<string, string | undefined>): Context {
  return propagation.extract(context.active(), carrier);
}

/** `traceparent` do contexto atual, para gravar (outbox) ou propagar (mensagem SQS). */
export function currentTraceparent(): string | undefined {
  const carrier: Record<string, string> = {};
  propagation.inject(context.active(), carrier);
  return carrier.traceparent;
}

/** Link para o span de origem (ex.: requisição que gravou o evento na outbox). */
export function linkFromTraceparent(traceparent: string | null | undefined): Link | undefined {
  if (!traceparent) return undefined;
  const ctx = trace.getSpanContext(propagation.extract(context.active(), { traceparent }));
  return ctx ? { context: ctx } : undefined;
}

/** Id do trace ativo (para o header X-Trace-Id e para os logs). */
export function activeTraceId(): string | undefined {
  const id = trace.getActiveSpan()?.spanContext().traceId;
  return id && id !== '00000000000000000000000000000000' ? id : undefined;
}

export { SpanKind, trace, context, ROOT_CONTEXT };
