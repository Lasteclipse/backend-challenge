import type { LoggerService } from '@nestjs/common';
import { jsonLogger } from './logger.ts';

/** Faz os logs internos do Nest (inicialização, rotas) saírem no mesmo JSON do resto. */
export class NestJsonLogger implements LoggerService {
  log(message: unknown, context?: string): void {
    jsonLogger.info(String(message), { context });
  }
  warn(message: unknown, context?: string): void {
    jsonLogger.warn(String(message), { context });
  }
  error(message: unknown, trace?: string, context?: string): void {
    jsonLogger.error(String(message), { context, trace: trace?.split('\n')[0] });
  }
  debug(): void {}
  verbose(): void {}
}
