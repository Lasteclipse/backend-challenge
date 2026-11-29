import { Migration } from '@mikro-orm/migrations';

/**
 * UPDATE do papel `wager_app` restrito às colunas que o código realmente muda.
 *
 * Com UPDATE na tabela inteira, quem controlasse a conexão da aplicação
 * (uma falha de injeção, uma credencial vazada) poderia reescrever o `payload`
 * de um evento da outbox antes da publicação, e o consumidor receberia um
 * `WalletBalanceChanged` forjado, ou alterar a inbox para reprocessar uma
 * mensagem. Agora cada tabela só aceita UPDATE no estado operacional:
 * - wallets: saldo, versão e updated_at (o trigger deferred amarra saldo ↔ ledger);
 * - wager_transactions: status, resultado e agendamento da retentativa;
 * - outbox_messages: controle de publicação (nunca o evento em si);
 * - inbox_messages: nenhum UPDATE (só INSERT … ON CONFLICT DO NOTHING).
 *
 * `SELECT … FOR UPDATE` exige UPDATE em ao menos uma coluna: continua valendo.
 */
const COLUMN_UPDATES: Record<string, string[]> = {
  wallets: ['balance', 'version', 'updated_at'],
  wager_transactions: [
    'status',
    'failure_code',
    'reference_transaction_id',
    'processed_at',
    'updated_at',
    'observed_balance',
    'reference_attempts',
    'next_reference_attempt_at',
  ],
  outbox_messages: ['attempts', 'next_attempt_at', 'published_at', 'last_error'],
};

export class Migration20261129150000_AppColumnPrivileges extends Migration {
  async up(): Promise<void> {
    this.addSql(`revoke update on wallets, wager_transactions, inbox_messages, outbox_messages from wager_app;`);
    for (const [table, columns] of Object.entries(COLUMN_UPDATES)) {
      this.addSql(`grant update (${columns.join(', ')}) on ${table} to wager_app;`);
    }
  }

  override async down(): Promise<void> {
    for (const [table, columns] of Object.entries(COLUMN_UPDATES)) {
      this.addSql(`revoke update (${columns.join(', ')}) on ${table} from wager_app;`);
    }
    this.addSql(`grant update on wallets, wager_transactions, inbox_messages, outbox_messages to wager_app;`);
  }
}
