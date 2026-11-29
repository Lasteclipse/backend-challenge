import { Money, type MoneyProps } from '../../domain/shared/money.ts';
import { newId } from '../../domain/shared/id.ts';
import { requireNonEmpty } from '../../domain/shared/guards.ts';
import { Wallet } from '../../domain/wallet/wallet.ts';
import { WagerTransaction } from '../../domain/wagering/wager-transaction.ts';
import { UniqueViolationError, WalletAlreadyExistsError } from '../errors.ts';
import { systemClock, type Clock, type UnitOfWork } from '../ports/unit-of-work.ts';
import { recordStatusEvents } from './wager-settlement.ts';
import type { RequestContext } from './process-wager-transaction.ts';
import { HouseAccount } from '../../domain/ledger/journal-entry.ts';

export interface CreateWalletCommand {
  playerId: string;
  initialBalance: MoneyProps;
}

export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export function toWalletView(wallet: Wallet): WalletView {
  return { id: wallet.id, playerId: wallet.playerId, balance: wallet.balance.toJSON(), version: wallet.version };
}

/**
 * Cria a wallet. Saldo inicial positivo gera, na mesma transação SQL, a
 * transação interna OPENING (já PROCESSED) e o lançamento CREDIT de abertura.
 * Wallet duplicada (mesmo jogador e moeda) é conflito.
 */
export class CreateWalletUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock = systemClock,
  ) {}

  async execute(command: CreateWalletCommand, context: RequestContext = {}): Promise<WalletView> {
    const playerId = requireNonEmpty(command.playerId, 'playerId');
    const initialBalance = Money.from(command.initialBalance);
    const at = this.clock();
    const walletId = newId(at.getTime());

    try {
      return await this.uow.run(async (repos) => {
        const { wallets, transactions, ledger } = repos;
        if (await wallets.findByPlayerAndCurrency(playerId, initialBalance.currency)) {
          throw new WalletAlreadyExistsError(playerId, initialBalance.currency);
        }
        const opening = initialBalance.isZero()
          ? undefined
          : WagerTransaction.opening({ walletId, playerId, money: initialBalance, at });
        const { wallet, openingEntry } = Wallet.open({
          id: walletId,
          playerId,
          initialBalance,
          openingTransactionId: opening?.id,
          at,
        });

        await wallets.insert(wallet);
        if (opening && openingEntry) {
          opening.markProcessed(undefined, at);
          await transactions.insert(opening, at, wallet.balance);
          await ledger.insert(openingEntry, HouseAccount.Funding);
          // Abertura também é mudança de saldo: eventos na mesma transação.
          await recordStatusEvents(repos, opening, wallet, openingEntry, wallet.balance, {
            correlationId: context.correlationId ?? opening.id,
            causationId: context.causationId,
          }, at);
        }
        return toWalletView(wallet);
      });
    } catch (err) {
      // Duas criações simultâneas: a checagem acima passa nas duas, e a UNIQUE do banco decide.
      if (err instanceof UniqueViolationError && err.constraint === 'wallets_player_currency_uq') {
        throw new WalletAlreadyExistsError(playerId, initialBalance.currency);
      }
      throw err;
    }
  }
}
