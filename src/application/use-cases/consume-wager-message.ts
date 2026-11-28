import { DomainError, InvalidArgumentError } from '../../domain/shared/domain-error.ts';
import { InboxMessage } from '../../domain/messaging/inbox-message.ts';
import { sha256Hex } from '../../domain/wagering/payload-hash.ts';
import { IdempotencyConflictError, TransientInfrastructureError, WalletNotFoundError } from '../errors.ts';
import { systemClock, type Clock, type TransactionalRepositories, type UnitOfWork } from '../ports/unit-of-work.ts';
import {
  isIdempotencyRace,
  type ParsedWagerCommand,
  type ProcessWagerCommand,
  type ProcessWagerTransactionUseCase,
} from './process-wager-transaction.ts';
import type { WagerResult } from './wager-settlement.ts';

export const WAGER_MESSAGE_TYPE = 'WagerTransactionRequested';

/**
 * O que o consumer deve fazer com a mensagem:
 * - `ack`: resultado final (processada, rejeitada, pendente, replay, duplicata
 *   ou conflito). Reenviar não muda nada; apagar da fila.
 * - `dead-letter`: erro permanente (mensagem inválida, wallet inexistente).
 *   Tentar de novo nunca vai dar certo; mandar para a DLQ para investigação.
 * Erro transitório não vira resultado: é lançado (TransientInfrastructureError)
 * e a mensagem volta para a fila com backoff.
 */
export type ConsumeOutcome =
  | { action: 'ack'; reason: 'processed'; result: WagerResult }
  | { action: 'ack'; reason: 'duplicate' }
  | { action: 'ack'; reason: 'conflict'; existingTransactionId: string }
  | { action: 'dead-letter'; reason: string; code: string };

interface ParsedMessage {
  messageId: string;
  parsed: ParsedWagerCommand;
}

/**
 * Consumo de uma mensagem da fila. Reusa O MESMO caso de uso da API
 * (ProcessWagerTransactionUseCase.executeWithin) e soma a inbox na MESMA
 * transação SQL: registro da mensagem, transação, saldo, lançamento e eventos
 * são confirmados juntos. Uma mensagem reentregue encontra o registro da
 * inbox e não é processada de novo.
 */
export class ConsumeWagerMessageUseCase {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly processWager: ProcessWagerTransactionUseCase,
    readonly consumerName = 'wager-transactions-consumer',
    private readonly clock: Clock = systemClock,
  ) {}

  async execute(rawBody: string): Promise<ConsumeOutcome> {
    let message: ParsedMessage;
    try {
      message = this.parseMessage(rawBody);
    } catch (err) {
      if (err instanceof DomainError) return { action: 'dead-letter', reason: err.message, code: err.code };
      throw err;
    }

    const payloadHash = sha256Hex(rawBody);
    const attempt = () => this.uow.run((repos) => this.consumeWithin(repos, message, payloadHash));
    try {
      try {
        return await attempt();
      } catch (err) {
        // Mesma key de outra mensagem confirmada no meio: na segunda volta ela é visível (replay/conflito).
        if (isIdempotencyRace(err)) return await attempt();
        throw err;
      }
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        return { action: 'ack', reason: 'conflict', existingTransactionId: err.existingTransactionId };
      }
      if (err instanceof WalletNotFoundError) return { action: 'dead-letter', reason: err.message, code: err.code };
      if (err instanceof DomainError) return { action: 'dead-letter', reason: err.message, code: err.code };
      if (err instanceof TransientInfrastructureError) throw err;
      // Desconhecido: tratado como transitório. Depois do limite de entregas, o SQS manda para a DLQ.
      throw new TransientInfrastructureError('DATABASE_UNAVAILABLE', err);
    }
  }

  private async consumeWithin(
    repos: TransactionalRepositories,
    message: ParsedMessage,
    payloadHash: string,
  ): Promise<ConsumeOutcome> {
    const now = this.clock();
    const inbox = InboxMessage.receive({
      messageId: message.messageId,
      consumerName: this.consumerName,
      payloadHash,
      receivedAt: now,
    });
    inbox.markProcessed(now);
    if (!(await repos.inbox.register(inbox))) return { action: 'ack', reason: 'duplicate' };

    const result = await this.processWager.executeWithin(repos, message.parsed, {
      correlationId: message.messageId,
      causationId: message.messageId,
    });
    return { action: 'ack', reason: 'processed', result };
  }

  /** Envelope { messageId, type, occurredAt, data } → comando validado. */
  private parseMessage(rawBody: string): ParsedMessage {
    let json: unknown;
    try {
      json = JSON.parse(rawBody);
    } catch {
      throw new InvalidArgumentError('message body is not valid JSON');
    }
    if (typeof json !== 'object' || json === null || Array.isArray(json)) {
      throw new InvalidArgumentError('message must be a JSON object');
    }
    const envelope = json as Record<string, unknown>;
    if (envelope.type !== WAGER_MESSAGE_TYPE) {
      throw new InvalidArgumentError(`unsupported message type "${String(envelope.type)}"`);
    }
    const messageId = envelope.messageId;
    if (typeof messageId !== 'string' || messageId.trim() === '' || messageId.length > 255) {
      throw new InvalidArgumentError('messageId must be a non-empty string up to 255 characters');
    }
    const data = envelope.data;
    if (typeof data !== 'object' || data === null) throw new InvalidArgumentError('data must be an object');
    const d = data as Record<string, unknown>;
    const money = d.money as Record<string, unknown> | undefined;
    const command: ProcessWagerCommand = {
      idempotencyKey: String(d.idempotencyKey ?? ''),
      providerId: asString(d.providerId, 'providerId'),
      externalTransactionId: asString(d.externalTransactionId, 'externalTransactionId'),
      playerId: asString(d.playerId, 'playerId'),
      walletId: asString(d.walletId, 'walletId'),
      roundId: asString(d.roundId, 'roundId'),
      gameId: asString(d.gameId, 'gameId'),
      kind: asString(d.kind, 'kind'),
      money: {
        amount: asString(money?.amount, 'money.amount'),
        currency: asString(money?.currency, 'money.currency'),
      },
      referenceExternalTransactionId:
        d.referenceExternalTransactionId === undefined || d.referenceExternalTransactionId === null
          ? undefined
          : asString(d.referenceExternalTransactionId, 'referenceExternalTransactionId'),
    };
    // Mesma validação da API: identidade do provedor e regras de valor iguais nos dois canais.
    return { messageId, parsed: this.processWager.parse(command) };
  }
}

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new InvalidArgumentError(`${field} must be a string`);
  return value;
}
