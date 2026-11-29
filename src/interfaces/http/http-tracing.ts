import type { NextFunction, Request, Response } from 'express';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { SpanStatusCode } from '@opentelemetry/api';
import { context, extractContext, SpanKind, trace, SERVICE_NAME } from '../../infrastructure/observability/tracing.ts';

/**
 * Um span SERVER por requisição, cobrindo tudo: autenticação, regras, banco e
 * resposta. Continua o trace do chamador se ele mandar `traceparent` (W3C) e
 * devolve `X-Trace-Id` para o cliente achar a requisição no Jaeger.
 *
 * Atributos: método, rota (o padrão, não a URL com ids), status. Nada do corpo.
 */
export function applyHttpTracing(app: NestExpressApplication): void {
  app.use((req: Request, res: Response, next: NextFunction) => {
    const parent = extractContext(req.headers as Record<string, string | undefined>);
    const span = trace.getTracer(SERVICE_NAME).startSpan(
      `HTTP ${req.method}`,
      { kind: SpanKind.SERVER, attributes: { 'http.request.method': req.method } },
      parent,
    );
    const traceId = span.spanContext().traceId;
    if (span.isRecording()) res.setHeader('X-Trace-Id', traceId);
    res.once('finish', () => {
      const route = (req.route as { path?: string } | undefined)?.path ?? 'unmatched';
      span.updateName(`${req.method} ${route}`);
      span.setAttribute('http.route', route);
      span.setAttribute('http.response.status_code', res.statusCode);
      if (res.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    });
    context.with(trace.setSpan(parent, span), next);
  });
}
