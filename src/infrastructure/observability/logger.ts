/**
 * Log estruturado em JSON, uma linha por evento. Campos de correlação
 * (correlationId, messageId, transactionId, walletId, providerId) entram como
 * campos próprios. Payloads financeiros completos NUNCA são logados.
 */
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
}

function write(level: string, msg: string, fields: LogFields = {}): void {
  const line = JSON.stringify({ level, time: new Date().toISOString(), msg, ...fields });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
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
