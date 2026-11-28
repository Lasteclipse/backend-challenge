import { Money, type MoneyProps } from '../../domain/shared/money.ts';
import { InvalidArgumentError } from '../../domain/shared/domain-error.ts';
import { requireNonEmpty, requireUuid } from '../../domain/shared/guards.ts';
import { computeWagerPayloadHash } from '../../domain/wagering/payload-hash.ts';
import { decideIdempotency } from '../../domain/wagering/idempotency.ts';
import {
  EXTERNAL_KINDS,
  WagerTransaction,
  type WagerTransactionKind,
} from '../../domain/wagering/wager-transaction.ts';
import {
  IdempotencyConflictError,
  UniqueViolationError,
  WalletNotFoundError,
} from '../errors.ts';
import { systemClock, type Clock, type TransactionalRepositories, type UnitOfWork } from '../ports/unit-of-work.ts';
import { settleAgainstLockedWallet, toWagerResult, type WagerResult } from './wager-settlement.ts';

/** Contrato de entrada, igual para HTTP e fila. */
export interface ProcessWagerCommand {
  idempotencyKey: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  referenceExternalTransactionId?: string | undefined;
}

const IDEMPOTENCY_CONSTRAINTS = new Set(['wager_tx_idempotency_key_uq', 'wager_tx_provider_external_uq']);

/**
 * Processa uma operação de provedor. É o MESMO caso de uso para a API HTTP e
 * para o consumer SQS.
 *
 * Sequência, toda dentro de uma transação SQL:
 * 1. trava a wallet (SELECT … FOR UPDATE): operações da mesma wallet passam
 *    uma de cada vez, em qualquer instância;
 * 2. só então consulta a idempotência — depois do lock, uma requisição
 *    repetida enxerga a original já gravada e devolve o replay;
 * 3. decide pelas regras do domínio e grava transação, saldo e lançamento.
 */
export class ProcessWagerTransactionUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock = systemClock,
  ) {}

  async execute(command: ProcessWagerCommand): Promise<WagerResult> {
    const input = parse(command);
    try {
      return await this.uow.run((repos) => this.process(repos, input));
    } catch (err) {
      // Mesma key chegando ao mesmo tempo para wallets diferentes: o lock por
      // wallet não serializa esse caso, e a UNIQUE do banco decide quem fica.
      if (err instanceof UniqueViolationError && err.constraint && IDEMPOTENCY_CONSTRAINTS.has(err.constraint)) {
        return this.uow.run(async (repos) => {
          const prior = await findPrior(repos, input);
          if (!prior) throw err;
          return prior;
        });
      }
      throw err;
    }
  }

  private async process(repos: TransactionalRepositories, input: ParsedCommand): Promise<WagerResult> {
    const wallet = await repos.wallets.findById(input.command.walletId, { forUpdate: true });
    if (!wallet) {
      // A key pode já ter sido usada (para outra wallet): ainda assim é replay ou conflito.
      const prior = await findPrior(repos, input);
      if (prior) return prior;
      throw new WalletNotFoundError(input.command.walletId);
    }

    const prior = await findPrior(repos, input);
    if (prior) return prior;

    const at = this.clock();
    const tx = WagerTransaction.create({
      providerId: input.command.providerId,
      externalTransactionId: input.command.externalTransactionId,
      idempotencyKey: input.command.idempotencyKey,
      payloadHash: input.payloadHash,
      walletId: input.command.walletId,
      playerId: input.command.playerId,
      roundId: input.command.roundId,
      gameId: input.command.gameId,
      kind: input.kind,
      money: input.money,
      referenceExternalTransactionId: input.command.referenceExternalTransactionId,
      at,
    });
    const balance = await settleAgainstLockedWallet(repos, tx, wallet, at, { isNew: true });
    return toWagerResult(tx, balance, false);
  }
}

interface ParsedCommand {
  command: ProcessWagerCommand;
  kind: WagerTransactionKind;
  money: Money;
  payloadHash: string;
}

/** Validação de formato antes de abrir transação: payload inválido nunca toca o banco. */
function parse(raw: ProcessWagerCommand): ParsedCommand {
  requireNonEmpty(raw.idempotencyKey, 'idempotencyKey');
  // walletId vai para uma coluna uuid: formato inválido seria erro do banco (500), não 400.
  const command: ProcessWagerCommand = { ...raw, walletId: requireUuid(raw.walletId, 'walletId') };
  if (!EXTERNAL_KINDS.includes(command.kind as WagerTransactionKind)) {
    throw new InvalidArgumentError(`kind must be one of ${EXTERNAL_KINDS.join(', ')}`);
  }
  const money = Money.from(command.money);
  const payloadHash = computeWagerPayloadHash({
    providerId: command.providerId,
    externalTransactionId: command.externalTransactionId,
    playerId: command.playerId,
    walletId: command.walletId,
    roundId: command.roundId,
    gameId: command.gameId,
    kind: command.kind,
    money: money.toJSON(),
    referenceExternalTransactionId: command.referenceExternalTransactionId,
  });
  return { command, kind: command.kind as WagerTransactionKind, money, payloadHash };
}

/**
 * Já existe transação para esta key (ou para este provider + id externo)?
 * Mesmo payload → replay com o resultado original; payload diferente → conflito.
 */
async function findPrior(repos: TransactionalRepositories, input: ParsedCommand): Promise<WagerResult | undefined> {
  const { command, payloadHash } = input;
  const byKey = await repos.transactions.findByIdempotencyKey(command.idempotencyKey);
  const existing =
    byKey ?? (await repos.transactions.findByProviderExternalId(command.providerId, command.externalTransactionId));
  if (!existing) return undefined;

  const decision = decideIdempotency(existing, payloadHash);
  // Mesma operação do provedor chegando com outra key também é conflito.
  if (decision.kind === 'conflict' || existing.idempotencyKey !== command.idempotencyKey) {
    throw new IdempotencyConflictError(command.idempotencyKey, existing.id);
  }
  const observed =
    (await repos.transactions.observedBalance(existing.id)) ?? Money.zero(existing.money.currency);
  return toWagerResult(existing, observed, true);
}
