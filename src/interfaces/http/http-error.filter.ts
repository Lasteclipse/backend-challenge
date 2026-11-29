import { Catch, HttpException, HttpStatus, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { errorFields, jsonLogger } from '../../infrastructure/observability/logger.ts';
import { metrics } from '../../infrastructure/observability/metrics.ts';
import { DomainError } from '../../domain/shared/domain-error.ts';
import {
  ApplicationError,
  IdempotencyConflictError,
  TransientInfrastructureError,
  WagerTransactionNotFoundError,
  WalletAlreadyExistsError,
  WalletNotFoundError,
  AuthenticationRequiredError,
  ForbiddenError,
  IdentityProviderUnavailableError,
} from '../../application/errors.ts';

export interface ErrorBody {
  error: { code: string; message: string; [extra: string]: unknown };
}

/**
 * Um único lugar traduz erros em HTTP, igual para todos os endpoints:
 *
 * | Situação                         | HTTP | O cliente pode reenviar?       |
 * |----------------------------------|------|--------------------------------|
 * | payload inválido                 | 400  | só depois de corrigir          |
 * | não encontrado                   | 404  | não                            |
 * | conflito (idempotência, wallet)  | 409  | não com essa key               |
 * | falha transitória                | 503  | sim, com a mesma key           |
 * | erro inesperado                  | 500  | sim (nada foi confirmado)      |
 *
 * Rejeição por regra de negócio (422) e aceite pendente (202) NÃO são erros:
 * o controller devolve o resultado da transação com esses status.
 */
@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const correlationId = (http.getRequest<{ correlationId?: string } | undefined>() ?? {}).correlationId;
    const { status, body, headers } = toHttp(exception, correlationId);
    if (exception instanceof IdempotencyConflictError) metrics.idempotencyConflicts.inc({ channel: 'http' });
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.status(status).json(body);
  }
}

function toHttp(
  exception: unknown,
  correlationId?: string,
): { status: number; body: ErrorBody; headers: Record<string, string> } {
  const out = (status: number, code: string, message: string, extra: Record<string, unknown> = {}, headers = {}) => ({
    status,
    body: { error: { code, message, ...extra } },
    headers,
  });

  if (exception instanceof IdempotencyConflictError) {
    return out(HttpStatus.CONFLICT, exception.code, exception.message, {
      existingTransactionId: exception.existingTransactionId,
    });
  }
  if (exception instanceof WalletAlreadyExistsError) return out(HttpStatus.CONFLICT, exception.code, exception.message);
  if (exception instanceof AuthenticationRequiredError) {
    return out(HttpStatus.UNAUTHORIZED, exception.code, exception.message, {}, { 'WWW-Authenticate': 'Bearer realm="wagering"' });
  }
  if (exception instanceof ForbiddenError) return out(HttpStatus.FORBIDDEN, exception.code, exception.message);
  if (exception instanceof IdentityProviderUnavailableError) {
    return out(HttpStatus.SERVICE_UNAVAILABLE, exception.code, exception.message, {}, { 'Retry-After': '1' });
  }
  if (exception instanceof WalletNotFoundError || exception instanceof WagerTransactionNotFoundError) {
    return out(HttpStatus.NOT_FOUND, exception.code, exception.message);
  }
  if (exception instanceof TransientInfrastructureError) {
    return out(HttpStatus.SERVICE_UNAVAILABLE, exception.code, 'Temporary failure, retry with the same Idempotency-Key', {
      reason: exception.reason,
    }, { 'Retry-After': '1' });
  }
  if (exception instanceof DomainError) return out(HttpStatus.BAD_REQUEST, exception.code, exception.message);
  if (exception instanceof ApplicationError) return out(HttpStatus.BAD_REQUEST, exception.code, exception.message);
  if (exception instanceof HttpException) {
    // JSON malformado, rota inexistente, corpo grande demais etc.
    const status = exception.getStatus();
    const code = status === 404 ? 'ROUTE_NOT_FOUND' : status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST';
    return out(status, code, exception.message);
  }

  // Inesperado: registra sem payload (pode conter dado financeiro) e devolve genérico.
  jsonLogger.error('unhandled error', { correlationId, ...errorFields(exception) });
  return out(HttpStatus.INTERNAL_SERVER_ERROR, 'INTERNAL_ERROR', 'Unexpected error', { correlationId });
}
