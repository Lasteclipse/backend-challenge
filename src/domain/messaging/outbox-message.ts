import { InvalidArgumentError } from '../shared/domain-error.ts';
import type { IntegrationEvent } from './integration-event.ts';

export interface OutboxMessageState {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: Readonly<Record<string, unknown>>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt: Date | undefined;
  publishedAt: Date | undefined;
}

/** Backoff exponencial da publicação: 1 s, 2 s, 4 s ... até 5 min entre tentativas. */
export const OUTBOX_BACKOFF = { baseMs: 1_000, maxMs: 5 * 60_000 } as const;

/**
 * Evento esperando publicação. É gravado na MESMA transação SQL da mudança
 * financeira; um worker publica depois do COMMIT. O id da mensagem é o
 * eventId: republicar o mesmo evento leva o mesmo id, e quem consome deduplica.
 */
export class OutboxMessage {
  private constructor(
    public readonly id: string,
    public readonly aggregateId: string,
    public readonly eventType: string,
    public readonly payload: Readonly<Record<string, unknown>>,
    public readonly occurredAt: Date,
    private _attempts: number,
    private _nextAttemptAt?: Date,
    private _publishedAt?: Date,
  ) {}

  static enqueue(event: IntegrationEvent<unknown>): OutboxMessage {
    const envelope = event.toJSON() as unknown as Record<string, unknown>;
    return new OutboxMessage(event.eventId, event.aggregateId, event.eventType, envelope, event.occurredAt, 0);
  }

  static rehydrate(state: OutboxMessageState): OutboxMessage {
    return new OutboxMessage(
      state.id,
      state.aggregateId,
      state.eventType,
      state.payload,
      state.occurredAt,
      state.attempts,
      state.nextAttemptAt,
      state.publishedAt,
    );
  }

  get attempts(): number {
    return this._attempts;
  }
  get nextAttemptAt(): Date | undefined {
    return this._nextAttemptAt;
  }
  get publishedAt(): Date | undefined {
    return this._publishedAt;
  }

  isPending(): boolean {
    return this._publishedAt === undefined;
  }

  /** Pendente e sem espera agendada (ou com a espera já vencida). */
  isDue(now: Date): boolean {
    return this.isPending() && (this._nextAttemptAt === undefined || this._nextAttemptAt.getTime() <= now.getTime());
  }

  markPublished(at: Date): void {
    if (!this.isPending()) throw new InvalidArgumentError(`outbox message ${this.id} already published`);
    this._publishedAt = at;
  }

  /** Incrementa attempts e agenda a próxima tentativa com backoff exponencial. */
  scheduleRetry(now: Date): void {
    if (!this.isPending()) throw new InvalidArgumentError(`outbox message ${this.id} already published`);
    this._attempts += 1;
    const delay = Math.min(OUTBOX_BACKOFF.baseMs * 2 ** (this._attempts - 1), OUTBOX_BACKOFF.maxMs);
    this._nextAttemptAt = new Date(now.getTime() + delay);
  }
}
