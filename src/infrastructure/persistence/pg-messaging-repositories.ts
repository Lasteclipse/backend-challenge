import { LockMode, type EntityManager } from '@mikro-orm/postgresql';
import { OutboxMessage } from '../../domain/messaging/outbox-message.ts';
import type { InboxMessage } from '../../domain/messaging/inbox-message.ts';
import type { InboxRepository, OutboxRepository } from '../../application/ports/repositories.ts';
import { OutboxSchema, type OutboxRecord } from './schemas.ts';
import { currentTraceparent } from '../observability/tracing.ts';

/**
 * traceparent de cada mensagem lida por claimDue. Fica na infraestrutura (o
 * domínio não sabe de tracing) e não custa consulta extra: o publisher pega
 * daqui para propagar o contexto no SQS.
 */
const traceParents = new WeakMap<OutboxMessage, string>();
export function traceParentOf(message: OutboxMessage): string | undefined {
  return traceParents.get(message);
}

const MAX_ERROR_LENGTH = 500;

function toOutboxMessage(r: OutboxRecord): OutboxMessage {
  const message = OutboxMessage.rehydrate({
    id: r.id,
    aggregateId: r.aggregateId,
    eventType: r.eventType,
    payload: r.payload,
    occurredAt: r.occurredAt,
    attempts: r.attempts,
    nextAttemptAt: r.nextAttemptAt ?? undefined,
    publishedAt: r.publishedAt ?? undefined,
  });
  if (r.traceParent) traceParents.set(message, r.traceParent);
  return message;
}

export class PgOutboxRepository implements OutboxRepository {
  constructor(private readonly em: EntityManager) {}

  async add(message: OutboxMessage): Promise<void> {
    await this.em.insert(OutboxSchema, {
      id: message.id,
      aggregateId: message.aggregateId,
      eventType: message.eventType,
      payload: { ...message.payload },
      occurredAt: message.occurredAt,
      attempts: message.attempts,
      nextAttemptAt: message.nextAttemptAt ?? null,
      publishedAt: null,
      lastError: null,
      // Quem gerou o evento (requisição HTTP, mensagem da fila): liga a publicação à origem no trace.
      traceParent: currentTraceparent() ?? null,
    });
  }

  async claimDue(now: Date, limit: number): Promise<OutboxMessage[]> {
    // LockMode.PESSIMISTIC_PARTIAL_WRITE = FOR UPDATE SKIP LOCKED.
    const records = await this.em.find(
      OutboxSchema,
      { publishedAt: null, $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }] },
      { orderBy: { occurredAt: 'asc', id: 'asc' }, limit, lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE, refresh: true },
    );
    return records.map(toOutboxMessage);
  }

  async markPublished(message: OutboxMessage): Promise<void> {
    await this.em.nativeUpdate(
      OutboxSchema,
      { id: message.id, publishedAt: null },
      { publishedAt: message.publishedAt ?? new Date(), attempts: message.attempts },
    );
  }

  async markManyPublished(messages: OutboxMessage[], at: Date): Promise<void> {
    if (messages.length === 0) return;
    await this.em.nativeUpdate(
      OutboxSchema,
      { id: { $in: messages.map((m) => m.id) }, publishedAt: null },
      { publishedAt: at },
    );
  }

  async saveRetry(message: OutboxMessage, error: string): Promise<void> {
    await this.em.nativeUpdate(
      OutboxSchema,
      { id: message.id, publishedAt: null },
      {
        attempts: message.attempts,
        nextAttemptAt: message.nextAttemptAt ?? null,
        lastError: error.slice(0, MAX_ERROR_LENGTH),
      },
    );
  }

  async pendingStats(now: Date): Promise<{ pending: number; oldestAgeMs: number }> {
    const [row] = await this.em.execute<Array<{ pending: string; oldest: Date | null }>>(
      `select count(*)::text as pending, min(occurred_at) as oldest from outbox_messages where published_at is null`,
    );
    const oldest = row?.oldest ? new Date(row.oldest) : undefined;
    return {
      pending: Number(row?.pending ?? 0),
      oldestAgeMs: oldest ? Math.max(0, now.getTime() - oldest.getTime()) : 0,
    };
  }
}

export class PgInboxRepository implements InboxRepository {
  constructor(private readonly em: EntityManager) {}

  async register(message: InboxMessage): Promise<boolean> {
    // ON CONFLICT DO NOTHING: se a mesma mensagem estiver sendo processada em
    // outra instância, este INSERT espera o COMMIT dela e então não insere nada.
    const rows = await this.em.execute<Array<{ message_id: string }>>(
      `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at, processed_at)
       values (?, ?, ?, ?, ?)
       on conflict (consumer_name, message_id) do nothing
       returning message_id`,
      [message.consumerName, message.messageId, message.payloadHash, message.receivedAt, message.processedAt ?? null],
    );
    return rows.length === 1;
  }

  async findPayloadHash(consumerName: string, messageId: string): Promise<string | undefined> {
    const rows = await this.em.execute<Array<{ payload_hash: string }>>(
      `select payload_hash from inbox_messages where consumer_name = ? and message_id = ?`,
      [consumerName, messageId],
    );
    return rows[0]?.payload_hash;
  }
}
