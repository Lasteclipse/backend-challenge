import { Body, Controller, Get, Headers, HttpStatus, Inject, Param, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ProcessWagerTransactionUseCase } from '../../application/use-cases/process-wager-transaction.ts';
import type { WagerResult } from '../../application/use-cases/wager-settlement.ts';
import { WalletQueries, type WagerTransactionView } from '../../application/use-cases/queries.ts';
import { jsonLogger } from '../../infrastructure/observability/logger.ts';
import { metrics } from '../../infrastructure/observability/metrics.ts';
import { parseWagerRequest } from './request-parsing.ts';
import { ProviderAuthGuard } from './provider-auth.guard.ts';
import { CorrelationId } from './observability.interceptor.ts';
import { Authorize, Caller, assertActsFor, canSeeProviderData, type CallerIdentity } from './auth/identity.ts';
import { WagerTransactionNotFoundError } from '../../application/errors.ts';

/**
 * Status HTTP do resultado de uma transação. O mesmo status é devolvido no
 * replay, então o provedor recebe a mesma resposta para a mesma requisição:
 *
 * - PROCESSED          → 200
 * - PENDING_REFERENCE  → 202 (aceita; será resolvida sem novo envio)
 * - REJECTED / FAILED  → 422 (decisão final; reenviar não muda nada)
 */
export function statusForResult(result: WagerResult): number {
  switch (result.status) {
    case 'PROCESSED':
      return HttpStatus.OK;
    case 'PENDING':
    case 'PENDING_REFERENCE':
      return HttpStatus.ACCEPTED;
    case 'REJECTED':
    case 'FAILED':
      return HttpStatus.UNPROCESSABLE_ENTITY;
  }
}

@Controller()
@UseGuards(ProviderAuthGuard)
export class WageringController {
  constructor(
    @Inject(ProcessWagerTransactionUseCase) private readonly processWager: ProcessWagerTransactionUseCase,
    @Inject(WalletQueries) private readonly queries: WalletQueries,
  ) {}

  /** Só provedor, e só em nome de si mesmo: o providerId do corpo tem de ser o do token. */
  @Post('wagering/transactions')
  @Authorize('provider')
  async submit(
    @Caller() caller: CallerIdentity,
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CorrelationId() correlationId: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WagerResult> {
    const started = performance.now();
    const command = parseWagerRequest(body, idempotencyKey);
    assertActsFor(caller, command.providerId, { operatorAllowed: false });
    const result = await this.processWager.execute(command, { correlationId, causationId: correlationId });
    res.status(statusForResult(result));

    const durationMs = performance.now() - started;
    if (result.idempotentReplay) metrics.idempotentReplays.inc({ channel: 'http' });
    else metrics.transactions.inc({ status: result.status, channel: 'http' });
    metrics.processing.observe(durationMs / 1000, { channel: 'http' });
    // Sem valores nem playerId: só identificadores e o resultado.
    jsonLogger.info('wager request handled', {
      correlationId,
      transactionId: result.transactionId,
      walletId: command.walletId,
      providerId: command.providerId,
      kind: command.kind,
      status: result.status,
      failureCode: result.failureCode,
      idempotentReplay: result.idempotentReplay,
      durationMs: Math.round(durationMs),
    });
    return result;
  }

  /** Transação de outro provedor responde 404, como se não existisse: não revela ids alheios. */
  @Get('wagering/transactions/:transactionId')
  async get(@Caller() caller: CallerIdentity, @Param('transactionId') transactionId: string): Promise<WagerTransactionView> {
    const view = await this.queries.getTransaction(transactionId);
    if (!canSeeProviderData(caller, view.providerId)) throw new WagerTransactionNotFoundError(transactionId);
    return view;
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  getByProvider(
    @Caller() caller: CallerIdentity,
    @Param('providerId') providerId: string,
    @Param('externalTransactionId') externalTransactionId: string,
  ): Promise<WagerTransactionView> {
    assertActsFor(caller, providerId, { operatorAllowed: true });
    return this.queries.getTransactionByProvider(providerId, externalTransactionId);
  }
}
