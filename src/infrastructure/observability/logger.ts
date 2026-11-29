import { activeTraceId } from './tracing.ts';
/**
 * Log estruturado em JSON, uma linha por evento. Campos de correlação
 * (correlationId, messageId, transactionId, walletId, providerId) entram como
 * campos próprios, para filtrar e agregar.
 *
 * Política de dados: NUNCA logar payloads completos, valores monetários,
 * saldos nem playerId. Os ids de transação e de wallet bastam para chegar a
 * tudo pelo banco, com controle de acesso, sem espalhar dado financeiro em log.
 */
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

/** Campos que nunca podem sair no log, mesmo que alguém passe por engano. */
const FORBIDDEN_FIELDS = new Set(['amount', 'money', 'balance', 'playerId', 'payload', 'body']);

const instance = process.env.INSTANCE_ID ?? process.env.HOSTNAME ?? 'local';

function sanitize(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    out[k] = FORBIDDEN_FIELDS.has(k) ? '[redacted]' : v;
  }
  return out;
}

/** Destino das linhas; trocável nos testes para capturar a saída. */
export const logSink = {
  write(level: string, line: string): void {
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  },
};

function write(level: string, msg: string, fields: LogFields = {}): void {
  // traceId liga a linha de log ao trace no Jaeger (só quando há span ativo).
  const traceId = activeTraceId();
  logSink.write(
    level,
    JSON.stringify({ level, time: new Date().toISOString(), instance, msg, ...(traceId ? { traceId } : {}), ...sanitize(fields) }),
  );
}

export const jsonLogger: Logger = {
  info: (msg, fields) => write('info', msg, fields),
  warn: (msg, fields) => write('warn', msg, fields),
  error: (msg, fields) => write('error', msg, fields),
};

export const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

export function errorFields(err: unknown): LogFields {
  return err instanceof Error ? { errorName: err.name, errorMessage: err.message } : { errorMessage: String(err) };
}
