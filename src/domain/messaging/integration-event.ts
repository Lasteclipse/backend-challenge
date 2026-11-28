import { newId } from '../shared/id.ts';
import { requireNonEmpty } from '../shared/guards.ts';

export interface EventContext {
  /** Liga todos os eventos de uma mesma requisição/mensagem de origem. */
  correlationId: string;
  /** O que causou este evento (ex.: messageId da fila, id da requisição HTTP). */
  causationId?: string | undefined;
  occurredAt: Date;
}

export interface IntegrationEventProps<T> {
  eventId: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string | undefined;
  occurredAt: Date;
  data: T;
}

export interface IntegrationEventEnvelope<T> {
  eventId: string;
  eventType: string;
  aggregateId: string;
  correlationId: string;
  causationId?: string;
  occurredAt: string;
  version: number;
  data: T;
}

/**
 * Envelope de evento de integração. `eventType` e `version` ficam no TIPO
 * (cada subclasse declara os seus), nunca numa string solta no call site.
 * `data` carrega só JSON estável (MoneyProps, ids), nunca instâncias de domínio.
 */
export abstract class IntegrationEvent<T> {
  abstract readonly eventType: string;
  abstract readonly version: number;

  readonly eventId: string;
  readonly aggregateId: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly occurredAt: Date;
  readonly data: Readonly<T>;

  protected constructor(props: IntegrationEventProps<T>) {
    this.eventId = requireNonEmpty(props.eventId, 'eventId');
    this.aggregateId = requireNonEmpty(props.aggregateId, 'aggregateId');
    this.correlationId = requireNonEmpty(props.correlationId, 'correlationId');
    if (props.causationId !== undefined) this.causationId = props.causationId;
    this.occurredAt = props.occurredAt;
    this.data = Object.freeze(structuredClone(props.data));
  }

  protected static props<T>(aggregateId: string, ctx: EventContext, data: T): IntegrationEventProps<T> {
    return {
      eventId: newId(ctx.occurredAt.getTime()),
      aggregateId,
      correlationId: ctx.correlationId,
      causationId: ctx.causationId,
      occurredAt: ctx.occurredAt,
      data,
    };
  }

  /** Envelope serializado gravado no payload da outbox. */
  toJSON(): IntegrationEventEnvelope<T> {
    return {
      eventId: this.eventId,
      eventType: this.eventType,
      aggregateId: this.aggregateId,
      correlationId: this.correlationId,
      ...(this.causationId !== undefined ? { causationId: this.causationId } : {}),
      occurredAt: this.occurredAt.toISOString(),
      version: this.version,
      data: this.data as T,
    };
  }
}
