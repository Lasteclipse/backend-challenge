import { Migration } from '@mikro-orm/migrations';

/**
 * Contexto de trace (W3C `traceparent`) de quem gerou o evento. O publisher o
 * propaga no SQS e liga o span de publicação ao da requisição de origem.
 * Metadado de diagnóstico: não entra no payload do evento, que segue estável.
 */
export class Migration20261129170000_OutboxTraceContext extends Migration {
  async up(): Promise<void> {
    this.addSql(`
      alter table outbox_messages
        add column trace_parent text
          check (trace_parent is null or trace_parent ~ '^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$');
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table outbox_messages drop column if exists trace_parent;`);
  }
}
