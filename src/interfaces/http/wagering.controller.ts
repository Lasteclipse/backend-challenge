import { Body, Controller, Get, Headers, HttpStatus, Inject, Param, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ProcessWagerTransactionUseCase } from '../../application/use-cases/process-wager-transaction.ts';
import type { WagerResult } from '../../application/use-cases/wager-settlement.ts';
import { WalletQueries, type WagerTransactionView } from '../../application/use-cases/queries.ts';
import { parseWagerRequest } from './request-parsing.ts';
import { ProviderAuthGuard } from './provider-auth.guard.ts';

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

  @Post('wagering/transactions')
  async submit(
    @Body() body: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<WagerResult> {
    const result = await this.processWager.execute(parseWagerRequest(body, idempotencyKey));
    res.status(statusForResult(result));
    return result;
  }

  @Get('wagering/transactions/:transactionId')
  get(@Param('transactionId') transactionId: string): Promise<WagerTransactionView> {
    return this.queries.getTransaction(transactionId);
  }

  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  getByProvider(
    @Param('providerId') providerId: string,
    @Param('externalTransactionId') externalTransactionId: string,
  ): Promise<WagerTransactionView> {
    return this.queries.getTransactionByProvider(providerId, externalTransactionId);
  }
}
