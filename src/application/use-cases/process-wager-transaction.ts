import { Money, type MoneyProps } from '../../domain/shared/money.ts';
import { InvalidArgumentError } from '../../domain/shared/domain-error.ts';
import { requireNonEmpty, requireUuid } from '../../domain/shared/guards.ts';
import { newId } from '../../domain/shared/id.ts';
import { computeWagerPayloadHash } from '../../domain/wagering/payload-hash.ts';
import { decideIdempotency } from '../../domain/wagering/idempotency.ts';
import { FailureCode } from '../../domain/wagering/failure-code.ts';
import {
  EXTERNAL_KINDS,
  WagerTransaction,
  type WagerTransactionKind,
} from '../../domain/wagering/wager-transaction.ts';
import { IdempotencyConflictError, UniqueViolationError, WalletNotFoundError } from '../errors.ts';
import { systemClock, type Clock, type TransactionalRepositories, type UnitOfWork } from '../ports/unit-of-work.ts';
import {
  settleAgainstLockedWallet,
  toWagerResult,
  type SettlementContext,
  type WagerResult,
} from './wager-settlement.ts';
import type { ReferenceRetryPolicy } from '../reference-retry-policy.ts';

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

/** De onde veio a operação: vira correlationId/causationId nos eventos. */
export interface RequestContext {
  correlationId?: string | undefined;
  causationId?: string | undefined;
}

export interface ParsedWagerCommand {
  command: ProcessWagerCommand;
  kind: WagerTransactionKind;
  money: Money;
  payloadHash: string;
}

const IDEMPOTENCY_CONSTRAINTS = new Set(['wager_tx_provider_idempotency_key_uq', 'wager_tx_provider_external_uq']);

export function isIdempotencyRace(err: unknown): err is UniqueViolationError {
  return err instanceof UniqueViolationError && !!err.constraint && IDEMPOTENCY_CONSTRAINTS.has(err.constraint);
}

/**
 * Processa uma operação de provedor. É o MESMO caso de uso para a API HTTP e
 * para o consumer SQS.
 *
 * Sequência, toda dentro de uma transação SQL:
 * 1. trava a wallet (SELECT … FOR UPDATE): operações da mesma wallet passam
 *    uma de cada vez, em qualquer instância;
 * 2. só então consulta a idempotência — depois do lock, uma requisição
 *    repetida enxerga a original já gravada e devolve o replay;
 * 3. decide pelas regras do domínio e grava transação, saldo, lançamento e
 *    eventos (outbox).
 */
export class ProcessWagerTransactionUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly clock: Clock = systemClock,
    private readonly referenceRetryPolicy?: ReferenceRetryPolicy,
  ) {}

  /** Validação de formato antes de abrir transação: payload inválido nunca toca o banco. */
  parse(raw: ProcessWagerCommand): ParsedWagerCommand {
    // Todos os identificadores antes de qualquer consulta: providerId e a key
    // entram na busca de idempotência, que roda antes de WagerTransaction.create.
    requireNonEmpty(raw.idempotencyKey, 'idempotencyKey');
    for (const field of ['providerId', 'externalTransactionId', 'playerId', 'roundId', 'gameId'] as const) {
      requireNonEmpty(raw[field], field);
    }
    if (raw.referenceExternalTransactionId !== undefined) {
      requireNonEmpty(raw.referenceExternalTransactionId, 'referenceExternalTransactionId');
    }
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

  async execute(command: ProcessWagerCommand, context: RequestContext = {}): Promise<WagerResult> {
    const input = this.parse(command);
    try {
      return await this.uow.run((repos) => this.executeWithin(repos, input, context));
    } catch (err) {
      // Mesma key chegando ao mesmo tempo para wallets diferentes: o lock por
      // wallet não serializa esse caso, e a UNIQUE do banco decide quem fica.
      if (isIdempotencyRace(err)) {
        return this.uow.run(async (repos) => {
          const prior = await findPrior(repos, input);
          if (!prior) throw err;
          return prior;
        });
      }
      throw err;
    }
  }

  /** O processamento em si, dentro de uma transação já aberta (o consumer da fila soma a inbox nela). */
  async executeWithin(
    repos: TransactionalRepositories,
    input: ParsedWagerCommand,
    context: RequestContext = {},
  ): Promise<WagerResult> {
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
    const tx = buildTransaction(input, at);
    const ctx: SettlementContext = {
      correlationId: context.correlationId ?? newId(at.getTime()),
      causationId: context.causationId,
      ...(this.referenceRetryPolicy ? { referenceRetryPolicy: this.referenceRetryPolicy } : {}),
    };
    const balance = await settleAgainstLockedWallet(repos, tx, wallet, at, { isNew: true }, ctx);
    return toWagerResult(tx, balance, false);
  }

  /**
   * Registra a operação como FAILED (erro permanente de infraestrutura):
   * terminal e auditável. Usado quando uma mensagem esgota as entregas por
   * falha de infraestrutura — em vez de ela sumir só para a DLQ, fica o
   * registro no banco, e um reenvio do provedor recebe a decisão final.
   *
   * Não mexe em saldo, ledger nem eventos. Se a operação já foi decidida
   * (corrida com outra entrega), devolve o resultado existente.
   */
  async recordFailureWithin(
    repos: TransactionalRepositories,
    input: ParsedWagerCommand,
  ): Promise<WagerResult | undefined> {
    try {
      const prior = await findPrior(repos, input);
      if (prior) return prior;
    } catch (err) {
      if (err instanceof IdempotencyConflictError) return undefined;
      throw err;
    }
    const wallet = await repos.wallets.findById(input.command.walletId);
    if (!wallet) return undefined;
    const at = this.clock();
    const tx = buildTransaction(input, at);
    tx.fail(FailureCode.PermanentInfrastructureError);
    await repos.transactions.insert(tx, at, wallet.balance);
    return toWagerResult(tx, wallet.balance, false);
  }

  /** Releitura depois de uma corrida de idempotência (a transação original já foi confirmada). */
  async findPriorWithin(repos: TransactionalRepositories, input: ParsedWagerCommand): Promise<WagerResult | undefined> {
    return findPrior(repos, input);
  }
}

function buildTransaction(input: ParsedWagerCommand, at: Date): WagerTransaction {
  return WagerTransaction.create({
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
}

/**
 * Já existe transação para esta key (ou para este provider + id externo)?
 * Mesmo payload → replay com o resultado original; payload diferente → conflito.
 */
async function findPrior(repos: TransactionalRepositories, input: ParsedWagerCommand): Promise<WagerResult | undefined> {
  const { command, payloadHash } = input;
  const byKey = await repos.transactions.findByIdempotencyKey(command.providerId, command.idempotencyKey);
  const existing =
    byKey ?? (await repos.transactions.findByProviderExternalId(command.providerId, command.externalTransactionId));
  if (!existing) return undefined;

  const decision = decideIdempotency(existing, payloadHash);
  // Mesma operação do provedor chegando com outra key também é conflito.
  if (decision.kind === 'conflict' || existing.idempotencyKey !== command.idempotencyKey) {
    throw new IdempotencyConflictError(command.idempotencyKey, existing.id);
  }
  const observed = (await repos.transactions.observedBalance(existing.id)) ?? Money.zero(existing.money.currency);
  return toWagerResult(existing, observed, true);
}
