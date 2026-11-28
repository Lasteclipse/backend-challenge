import { describe, expect, test } from 'bun:test';
import { HttpErrorFilter } from '../../../src/interfaces/http/http-error.filter.ts';
import { statusForResult } from '../../../src/interfaces/http/wagering.controller.ts';
import {
  IdempotencyConflictError,
  TransientInfrastructureError,
  WalletAlreadyExistsError,
  WalletNotFoundError,
} from '../../../src/application/errors.ts';
import { InvalidMoneyError } from '../../../src/domain/shared/domain-error.ts';
import type { WagerResult } from '../../../src/application/use-cases/wager-settlement.ts';

/** Executa o filtro com uma resposta falsa e devolve o que ele escreveu. */
function render(error: unknown) {
  const written: { status?: number; body?: { error: Record<string, unknown> }; headers: Record<string, string> } = { headers: {} };
  const res = {
    setHeader: (k: string, v: string) => (written.headers[k] = v),
    status(code: number) {
      written.status = code;
      return this;
    },
    json(body: { error: Record<string, unknown> }) {
      written.body = body;
    },
  };
  const host = { switchToHttp: () => ({ getResponse: () => res }) };
  const original = console.error;
  console.error = () => {};
  try {
    new HttpErrorFilter().catch(error, host as never);
  } finally {
    console.error = original;
  }
  return written;
}

describe('Mapeamento de erros para HTTP', () => {
  test.each([
    ['payload inválido', new InvalidMoneyError('x'), 400, 'INVALID_MONEY'],
    ['conflito de idempotência', new IdempotencyConflictError('k', 'tx-1'), 409, 'IDEMPOTENCY_CONFLICT'],
    ['wallet duplicada', new WalletAlreadyExistsError('p', 'BRL'), 409, 'WALLET_ALREADY_EXISTS'],
    ['não encontrado', new WalletNotFoundError('w'), 404, 'WALLET_NOT_FOUND'],
    ['falha transitória', new TransientInfrastructureError('LOCK_TIMEOUT'), 503, 'TRANSIENT_FAILURE'],
    ['erro inesperado', new Error('boom com dado sensível'), 500, 'INTERNAL_ERROR'],
  ])('%s → %d', (_, error, status, code) => {
    const out = render(error);
    expect(out.status).toBe(status);
    expect(out.body?.error.code).toBe(code);
  });

  test('503 avisa quando tentar de novo e o motivo', () => {
    const out = render(new TransientInfrastructureError('DEADLOCK'));
    expect(out.headers['Retry-After']).toBe('1');
    expect(out.body?.error.reason).toBe('DEADLOCK');
  });

  test('erro inesperado não vaza a mensagem interna', () => {
    expect(render(new Error('saldo 975.00 do jogador X')).body?.error.message).toBe('Unexpected error');
  });

  test('conflito informa a transação existente', () => {
    expect(render(new IdempotencyConflictError('k', 'tx-9')).body?.error.existingTransactionId).toBe('tx-9');
  });
});

describe('Status HTTP do resultado da transação', () => {
  const result = (status: WagerResult['status']): WagerResult => ({
    transactionId: 't',
    status,
    balance: { amount: '0.00', currency: 'BRL' },
    idempotentReplay: false,
  });
  test.each([
    ['PROCESSED', 200],
    ['PENDING_REFERENCE', 202],
    ['PENDING', 202],
    ['REJECTED', 422],
    ['FAILED', 422],
  ] as const)('%s → %d', (status, http) => {
    expect(statusForResult(result(status))).toBe(http);
  });
});
