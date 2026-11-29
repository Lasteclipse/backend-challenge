import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CreateWalletUseCase, type WalletView } from '../../application/use-cases/create-wallet.ts';
import { WalletQueries, type LedgerPageView, type WalletDetailsView } from '../../application/use-cases/queries.ts';
import { ReconcileWalletUseCase, type ReconciliationReport } from '../../application/use-cases/reconcile-wallet.ts';
import { parseCreateWalletBody, parseLimit } from './request-parsing.ts';
import { ProviderAuthGuard } from './provider-auth.guard.ts';
import { CorrelationId } from './observability.interceptor.ts';
import { Authorize } from './auth/identity.ts';

@Controller('wallets')
@UseGuards(ProviderAuthGuard)
export class WalletsController {
  constructor(
    @Inject(CreateWalletUseCase) private readonly createWallet: CreateWalletUseCase,
    @Inject(WalletQueries) private readonly queries: WalletQueries,
    @Inject(ReconcileWalletUseCase) private readonly reconcile: ReconcileWalletUseCase,
  ) {}

  /** Carteira é aberta pela operação (cadastro do jogador), não pelo provedor de jogo. */
  @Post()
  @Authorize('operator')
  @HttpCode(HttpStatus.CREATED)
  create(@Body() body: unknown, @CorrelationId() correlationId: string | undefined): Promise<WalletView> {
    return this.createWallet.execute(parseCreateWalletBody(body), { correlationId, causationId: correlationId });
  }

  @Get(':walletId')
  get(@Param('walletId') walletId: string): Promise<WalletDetailsView> {
    return this.queries.getWallet(walletId);
  }

  /**
   * Só a operação: o extrato mostra as transações de TODOS os provedores da
   * carteira, com valores. Um provedor não pode ver o que outro fez.
   */
  @Get(':walletId/ledger')
  @Authorize('operator')
  ledger(
    @Param('walletId') walletId: string,
    @Query('cursor') cursor: string | undefined,
    @Query('limit') limit: string | undefined,
  ): Promise<LedgerPageView> {
    return this.queries.getLedger(walletId, { cursor, limit: parseLimit(limit) });
  }

  @Post(':walletId/reconciliation')
  @Authorize('operator')
  @HttpCode(HttpStatus.OK)
  reconciliation(@Param('walletId') walletId: string): Promise<ReconciliationReport> {
    return this.reconcile.execute(walletId);
  }
}
