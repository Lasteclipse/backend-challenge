import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { TrialBalanceQuery, type TrialBalanceView } from '../../application/use-cases/trial-balance.ts';
import { ProviderAuthGuard } from './provider-auth.guard.ts';
import { Authorize } from './auth/identity.ts';

/** Livro de partidas dobradas: visão global, para a operação (não para provedores). */
@Controller('ledger')
@UseGuards(ProviderAuthGuard)
@Authorize('operator')
export class LedgerController {
  constructor(@Inject(TrialBalanceQuery) private readonly trialBalance: TrialBalanceQuery) {}

  @Get('trial-balance')
  get(@Query('currency') currency: string | undefined): Promise<TrialBalanceView> {
    return this.trialBalance.execute(currency);
  }
}
