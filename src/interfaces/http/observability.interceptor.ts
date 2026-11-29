import {
  createParamDecorator,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Observable } from 'rxjs';
import { newId } from '../../domain/shared/id.ts';
import { metrics } from '../../infrastructure/observability/metrics.ts';
import { trace } from '../../infrastructure/observability/tracing.ts';

export interface CorrelatedRequest extends Request {
  correlationId?: string;
}

const CORRELATION_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Para toda requisição HTTP:
 * - correlationId: usa X-Correlation-Id ou X-Request-Id (o nginx gera um) se
 *   vier num formato seguro; senão gera um. Devolve no header X-Correlation-Id
 *   e passa para os casos de uso, que o gravam nos eventos da outbox;
 * - métricas de contagem e duração por rota (o padrão da rota, não a URL,
 *   para não explodir a cardinalidade com ids).
 */
@Injectable()
export class ObservabilityInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<CorrelatedRequest>();
    const res = http.getResponse<Response>();
    const incoming = (req.headers['x-correlation-id'] ?? req.headers['x-request-id']) as string | undefined;
    req.correlationId = incoming && CORRELATION_PATTERN.test(incoming) ? incoming : newId();
    res.setHeader('X-Correlation-Id', req.correlationId);
    trace.getActiveSpan()?.setAttribute('correlation.id', req.correlationId);

    const started = performance.now();
    const route = (req.route as { path?: string } | undefined)?.path ?? 'unmatched';
    // 'finish' tem o status FINAL, inclusive quando o filtro de erros responde.
    res.once('finish', () => {
      metrics.httpRequests.inc({ method: req.method, route, status: String(res.statusCode) });
      metrics.httpDuration.observe((performance.now() - started) / 1000, { method: req.method, route });
    });
    return next.handle();
  }
}

/** Injeta o correlationId da requisição num parâmetro do controller. */
export const CorrelationId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string | undefined => ctx.switchToHttp().getRequest<CorrelatedRequest>().correlationId,
);
