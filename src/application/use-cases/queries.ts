import type { MoneyProps } from '../../domain/shared/money.ts';
import { requireNonEmpty, requireUuid } from '../../domain/shared/guards.ts';
import { InvalidArgumentError } from '../../domain/shared/domain-error.ts';
import type { WalletLedgerEntry } from '../../domain/wallet/wallet-ledger-entry.ts';
import type { WagerTransaction } from '../../domain/wagering/wager-transaction.ts';
import { WagerTransactionNotFoundError, WalletNotFoundError } from '../errors.ts';
import type { UnitOfWork } from '../ports/unit-of-work.ts';
import { toWalletView, type WalletView } from './create-wallet.ts';

export interface WalletDetailsView extends WalletView {
  currency: string;
  createdAt: string;
  updatedAt: string;
}

export interface LedgerEntryView {
  id: string;
  transactionId: string;
  walletVersion: number;
  direction: string;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  createdAt: string;
}

export interface LedgerPageView {
  items: LedgerEntryView[];
  /** Cursor opaco para a próxima página; `null` na última. */
  nextCursor: string | null;
}

export interface WagerTransactionView {
  id: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  referenceExternalTransactionId: string | null;
  referenceTransactionId: string | null;
  status: string;
  failureCode: string | null;
  createdAt: string;
  processedAt: string | null;
}

export const LEDGER_DEFAULT_LIMIT = 50;
export const LEDGER_MAX_LIMIT = 200;

/**
 * Cursor opaco do ledger: a walletVersion do último item, em base64url com
 * prefixo de versão do formato. O cliente não deve (nem precisa) interpretar.
 */
export const ledgerCursor = {
  encode(afterVersion: number): string {
    return Buffer.from(`v1:${afterVersion}`, 'utf8').toString('base64url');
  },
  decode(cursor: string): number {
    const decoded = Buffer.from(requireNonEmpty(cursor, 'cursor', 64), 'base64url').toString('utf8');
    const match = /^v1:(\d{1,9})$/.exec(decoded);
    if (!match) throw new InvalidArgumentError('cursor is invalid');
    return Number(match[1]);
  },
};

function toLedgerEntryView(e: WalletLedgerEntry): LedgerEntryView {
  return {
    id: e.id,
    transactionId: e.transactionId,
    walletVersion: e.walletVersion,
    direction: e.direction,
    money: e.money.toJSON(),
    balanceBefore: e.balanceBefore.toJSON(),
    balanceAfter: e.balanceAfter.toJSON(),
    createdAt: e.createdAt.toISOString(),
  };
}

export function toWagerTransactionView(tx: WagerTransaction): WagerTransactionView {
  return {
    id: tx.id,
    providerId: tx.providerId,
    externalTransactionId: tx.externalTransactionId,
    walletId: tx.walletId,
    playerId: tx.playerId,
    roundId: tx.roundId,
    gameId: tx.gameId,
    kind: tx.kind,
    money: tx.money.toJSON(),
    referenceExternalTransactionId: tx.referenceExternalTransactionId ?? null,
    referenceTransactionId: tx.referenceTransactionId ?? null,
    status: tx.status,
    failureCode: tx.failureCode ?? null,
    createdAt: tx.createdAt.toISOString(),
    processedAt: tx.processedAt?.toISOString() ?? null,
  };
}

/** Consultas de leitura. Rodam numa transação curta, sem lock. */
export class WalletQueries {
  constructor(private readonly uow: UnitOfWork) {}

  async getWallet(walletId: string): Promise<WalletDetailsView> {
    const id = requireUuid(walletId, 'walletId');
    return this.uow.run(async ({ wallets }) => {
      const wallet = await wallets.findById(id);
      if (!wallet) throw new WalletNotFoundError(id);
      return {
        ...toWalletView(wallet),
        currency: wallet.currency,
        createdAt: wallet.createdAt.toISOString(),
        updatedAt: wallet.updatedAt.toISOString(),
      };
    });
  }

  async getLedger(walletId: string, options: { cursor?: string | undefined; limit?: number | undefined }): Promise<LedgerPageView> {
    const id = requireUuid(walletId, 'walletId');
    const limit = options.limit ?? LEDGER_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > LEDGER_MAX_LIMIT) {
      throw new InvalidArgumentError(`limit must be an integer between 1 and ${LEDGER_MAX_LIMIT}`);
    }
    const afterVersion = options.cursor !== undefined ? ledgerCursor.decode(options.cursor) : undefined;
    return this.uow.run(async ({ wallets, ledger }) => {
      if (!(await wallets.findById(id))) throw new WalletNotFoundError(id);
      const page = await ledger.listByWallet(id, { afterVersion, limit });
      return {
        items: page.entries.map(toLedgerEntryView),
        nextCursor: page.nextAfterVersion !== undefined ? ledgerCursor.encode(page.nextAfterVersion) : null,
      };
    });
  }

  async getTransaction(transactionId: string): Promise<WagerTransactionView> {
    const id = requireUuid(transactionId, 'transactionId');
    return this.uow.run(async ({ transactions }) => {
      const tx = await transactions.findById(id);
      if (!tx) throw new WagerTransactionNotFoundError(id);
      return toWagerTransactionView(tx);
    });
  }

  async getTransactionByProvider(providerId: string, externalTransactionId: string): Promise<WagerTransactionView> {
    requireNonEmpty(providerId, 'providerId');
    requireNonEmpty(externalTransactionId, 'externalTransactionId');
    return this.uow.run(async ({ transactions }) => {
      const tx = await transactions.findByProviderExternalId(providerId, externalTransactionId);
      if (!tx) throw new WagerTransactionNotFoundError(`${providerId}/${externalTransactionId}`);
      return toWagerTransactionView(tx);
    });
  }
}
