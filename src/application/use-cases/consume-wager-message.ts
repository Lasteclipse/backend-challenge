import { DomainError, InvalidArgumentError } from '../../domain/shared/domain-error.ts';
import { InboxMessage } from '../../domain/messaging/inbox-message.ts';
import { requireNonEmpty } from '../../domain/shared/guards.ts';
import { sha256Hex } from '../../domain/wagering/payload-hash.ts';
import {
  IdempotencyConflictError,
  InboxPayloadConflictError,
  TransientInfrastructureError,
  WalletNotFoundError,
} from '../errors.ts';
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
export type ConsumeOutcome = (
  | { action: 'ack'; reason: 'processed'; result: WagerResult }
  | { action: 'ack'; reason: 'duplicate' }
  | { action: 'ack'; reason: 'conflict'; existingTransactionId: string }
  | { action: 'dead-letter'; reason: string; code: string }
) & { meta: MessageMeta };

/** Identificadores para log e métricas (nunca valores financeiros). */
export interface MessageMeta {
  messageId?: string;
  walletId?: string;
  providerId?: string;
}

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
      if (err instanceof DomainError) {
        return { action: 'dead-letter', reason: err.message, code: err.code, meta: bestEffortMeta(rawBody) };
      }
      throw err;
    }
    const meta: MessageMeta = {
      messageId: message.messageId,
      walletId: message.parsed.command.walletId,
      providerId: message.parsed.command.providerId,
    };

    const payloadHash = inboxPayloadHash(message);
    const attempt = () => this.uow.run((repos) => this.consumeWithin(repos, message, payloadHash));
    try {
      try {
        return { ...(await attempt()), meta } as ConsumeOutcome;
      } catch (err) {
        // Mesma key de outra mensagem confirmada no meio: na segunda volta ela é visível (replay/conflito).
        if (isIdempotencyRace(err)) return { ...(await attempt()), meta } as ConsumeOutcome;
        throw err;
      }
    } catch (err) {
      if (err instanceof IdempotencyConflictError) {
        return { action: 'ack', reason: 'conflict', existingTransactionId: err.existingTransactionId, meta };
      }
      if (err instanceof InboxPayloadConflictError) {
        return { action: 'dead-letter', reason: err.message, code: err.code, meta };
      }
      if (err instanceof WalletNotFoundError) return { action: 'dead-letter', reason: err.message, code: err.code, meta };
      if (err instanceof DomainError) return { action: 'dead-letter', reason: err.message, code: err.code, meta };
      if (err instanceof TransientInfrastructureError) throw err;
      // Desconhecido: tratado como transitório. Depois do limite de entregas, o SQS manda para a DLQ.
      throw new TransientInfrastructureError('DATABASE_UNAVAILABLE', err);
    }
  }

  private async consumeWithin(
    repos: TransactionalRepositories,
    message: ParsedMessage,
    payloadHash: string,
  ): Promise<{ action: 'ack'; reason: 'processed'; result: WagerResult } | { action: 'ack'; reason: 'duplicate' }> {
    const now = this.clock();
    const inbox = InboxMessage.receive({
      messageId: message.messageId,
      consumerName: this.consumerName,
      payloadHash,
      receivedAt: now,
    });
    inbox.markProcessed(now);
    if (!(await repos.inbox.register(inbox))) {
      // Reentrega legítima traz o mesmo conteúdo. messageId reaproveitado com
      // outro conteúdo é erro do produtor: não descartar em silêncio.
      const registered = await repos.inbox.findPayloadHash(this.consumerName, message.messageId);
      if (registered !== undefined && registered !== payloadHash) {
        throw new InboxPayloadConflictError(message.messageId);
      }
      return { action: 'ack', reason: 'duplicate' };
    }

    const result = await this.processWager.executeWithin(repos, message.parsed, {
      correlationId: message.messageId,
      causationId: message.messageId,
    });
    return { action: 'ack', reason: 'processed', result };
  }

  /**
   * Última entrega e a infraestrutura continua falhando: registra a operação
   * como FAILED (terminal, auditável) e a mensagem na inbox, na mesma
   * transação. Devolve `undefined` se não deu para registrar (ex.: banco ainda
   * fora); aí a mensagem segue para a DLQ pela redrive policy da fila.
   */
  async recordPermanentFailure(rawBody: string): Promise<WagerResult | undefined> {
    const message = this.parseMessage(rawBody);
    return this.uow.run(async (repos) => {
      const result = await this.processWager.recordFailureWithin(repos, message.parsed);
      if (!result) return undefined;
      const now = this.clock();
      const inbox = InboxMessage.receive({
        messageId: message.messageId,
        consumerName: this.consumerName,
        payloadHash: inboxPayloadHash(message),
        receivedAt: now,
      });
      inbox.markProcessed(now);
      await repos.inbox.register(inbox);
      return result;
    });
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
    const messageId = requireNonEmpty(envelope.messageId, 'messageId');
    const data = envelope.data;
    if (typeof data !== 'object' || data === null) throw new InvalidArgumentError('data must be an object');
    const d = data as Record<string, unknown>;
    const money = d.money as Record<string, unknown> | undefined;
    const command: ProcessWagerCommand = {
      idempotencyKey: asString(d.idempotencyKey, 'idempotencyKey'),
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

/**
 * Hash do conteúdo de negócio da mensagem: key + payloadHash da operação.
 * Metadados de transporte (occurredAt, formatação do JSON) não entram: um
 * reenvio do produtor com o mesmo conteúdo continua sendo duplicata.
 */
function inboxPayloadHash(message: ParsedMessage): string {
  return sha256Hex(`${WAGER_MESSAGE_TYPE}\n${message.parsed.command.idempotencyKey}\n${message.parsed.payloadHash}`);
}

/** Melhor esforço para identificar uma mensagem inválida no log (sem confiar no formato). */
function bestEffortMeta(rawBody: string): MessageMeta {
  try {
    const json = JSON.parse(rawBody) as { messageId?: unknown; data?: { walletId?: unknown; providerId?: unknown } };
    const pick = (v: unknown) => (typeof v === 'string' && v.length <= 255 ? v : undefined);
    return { messageId: pick(json.messageId), walletId: pick(json.data?.walletId), providerId: pick(json.data?.providerId) };
  } catch {
    return {};
  }
}

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new InvalidArgumentError(`${field} must be a string`);
  return value;
}
