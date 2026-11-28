import { describe, expect, test } from 'bun:test';
import {
  WagerTransaction,
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
} from '../../../../src/domain/wagering/wager-transaction.ts';
import { FailureCode } from '../../../../src/domain/wagering/failure-code.ts';
import { LedgerDirection } from '../../../../src/domain/wallet/wallet-ledger-entry.ts';
import {
  InvalidArgumentError,
  InvalidTransactionStateError,
} from '../../../../src/domain/shared/domain-error.ts';
import { T0, WALLET, PLAYER, brl, makeTx } from '../fixtures.ts';

describe('WagerTransaction.create: validação', () => {
  test('nasce PENDING, sem failureCode e sem processedAt', () => {
    const tx = makeTx(Kind.Bet);
    expect(tx.status).toBe(Status.Pending);
    expect(tx.failureCode).toBeUndefined();
    expect(tx.processedAt).toBeUndefined();
    expect(tx.isTerminal()).toBe(false);
  });

  test('OPENING não pode ser submetido por provedor', () => {
    expect(() => makeTx(Kind.Opening)).toThrow(InvalidArgumentError);
  });

  test.each([Kind.Refund, Kind.Rollback])('%s exige referenceExternalTransactionId', (kind) => {
    expect(() => makeTx(kind)).toThrow(InvalidArgumentError);
    expect(makeTx(kind, { referenceExternalTransactionId: 'bet-1' }).requiresReference()).toBe(true);
  });

  test('BET não aceita referência', () => {
    expect(() => makeTx(Kind.Bet, { referenceExternalTransactionId: 'x' })).toThrow(InvalidArgumentError);
  });

  test.each([Kind.Win, Kind.Loss])('%s aceita referência opcional', (kind) => {
    expect(makeTx(kind).referenceExternalTransactionId).toBeUndefined();
    expect(makeTx(kind, { referenceExternalTransactionId: 'bet-1' }).referenceExternalTransactionId).toBe('bet-1');
  });

  test('transação não pode referenciar a si mesma', () => {
    expect(() =>
      makeTx(Kind.Rollback, { externalTransactionId: 'same', referenceExternalTransactionId: 'same' }),
    ).toThrow(InvalidArgumentError);
  });

  test.each([Kind.Bet, Kind.Win, Kind.Refund])('%s com valor zero é recusado', (kind) => {
    const ref = kind === Kind.Refund ? { referenceExternalTransactionId: 'bet-1' } : {};
    expect(() => makeTx(kind, { amount: '0.00', ...ref })).toThrow(InvalidArgumentError);
  });

  test.each(['externalTransactionId', 'idempotencyKey', 'roundId', 'gameId', 'providerId'])(
    '%s acima de 255 caracteres é recusado',
    (field) => {
      const key = field === 'idempotencyKey' ? {} : { idempotencyKey: 'short-key' };
      expect(() => makeTx(Kind.Bet, { ...key, [field]: 'x'.repeat(256) })).toThrow(InvalidArgumentError);
      expect(makeTx(Kind.Bet, { ...key, [field]: 'x'.repeat(255) }).status).toBe(Status.Pending);
    },
  );

  test('LOSS aceita valor zero', () => {
    expect(makeTx(Kind.Loss, { amount: '0.00' }).money.isZero()).toBe(true);
  });

  test.each(['providerId', 'externalTransactionId', 'idempotencyKey', 'payloadHash', 'walletId', 'playerId', 'roundId', 'gameId'])(
    '%s vazio é recusado',
    (field) => {
      expect(() => makeTx(Kind.Bet, { [field]: '' })).toThrow(InvalidArgumentError);
    },
  );
});

describe('WagerTransaction: transições de status', () => {
  test('PENDING → PROCESSED grava referência e processedAt', () => {
    const tx = makeTx(Kind.Win);
    tx.markProcessed('ref-id', T0);
    expect(tx.status).toBe(Status.Processed);
    expect(tx.referenceTransactionId).toBe('ref-id');
    expect(tx.processedAt).toEqual(T0);
  });

  test('PENDING → PENDING_REFERENCE → PROCESSED', () => {
    const tx = makeTx(Kind.Rollback, { referenceExternalTransactionId: 'bet-1' });
    tx.markPendingReference();
    expect(tx.status).toBe(Status.PendingReference);
    expect(tx.isTerminal()).toBe(false);
    tx.markProcessed('bet-id', T0);
    expect(tx.status).toBe(Status.Processed);
  });

  test('PENDING_REFERENCE → REJECTED (referência não apareceu)', () => {
    const tx = makeTx(Kind.Refund, { referenceExternalTransactionId: 'bet-1' });
    tx.markPendingReference();
    tx.reject(FailureCode.ReferenceNotFound);
    expect(tx.status).toBe(Status.Rejected);
    expect(tx.failureCode).toBe(FailureCode.ReferenceNotFound);
  });

  test('PENDING → FAILED guarda o código', () => {
    const tx = makeTx(Kind.Bet);
    tx.fail(FailureCode.PermanentInfrastructureError);
    expect(tx.status).toBe(Status.Failed);
    expect(tx.failureCode).toBe(FailureCode.PermanentInfrastructureError);
    expect(tx.isTerminal()).toBe(true);
  });

  test('PENDING_REFERENCE não volta para PENDING_REFERENCE', () => {
    const tx = makeTx(Kind.Refund, { referenceExternalTransactionId: 'bet-1' });
    tx.markPendingReference();
    expect(() => tx.markPendingReference()).toThrow(InvalidTransactionStateError);
  });

  const terminalize: Array<[string, (tx: WagerTransaction) => void]> = [
    ['PROCESSED', (tx) => tx.markProcessed(undefined, T0)],
    ['REJECTED', (tx) => tx.reject(FailureCode.InsufficientFunds)],
    ['FAILED', (tx) => tx.fail(FailureCode.PermanentInfrastructureError)],
  ];
  const transitions: Array<[string, (tx: WagerTransaction) => void]> = [
    ['markProcessed', (tx) => tx.markProcessed(undefined, T0)],
    ['markPendingReference', (tx) => tx.markPendingReference()],
    ['reject', (tx) => tx.reject(FailureCode.InsufficientFunds)],
    ['fail', (tx) => tx.fail(FailureCode.PermanentInfrastructureError)],
  ];
  for (const [terminal, toTerminal] of terminalize) {
    test.each(transitions)(`estado terminal ${terminal} não aceita %s`, (_, transition) => {
      const tx = makeTx(Kind.Bet);
      toTerminal(tx);
      const before = { status: tx.status, code: tx.failureCode, at: tx.processedAt };
      expect(() => transition(tx)).toThrow(InvalidTransactionStateError);
      expect({ status: tx.status, code: tx.failureCode, at: tx.processedAt }).toEqual(before);
    });
  }
});

describe('WagerTransaction: consultas de domínio', () => {
  test('affectsBalance é falso só para LOSS', () => {
    expect(makeTx(Kind.Loss).affectsBalance()).toBe(false);
    expect(makeTx(Kind.Bet).affectsBalance()).toBe(true);
    expect(makeTx(Kind.Win).affectsBalance()).toBe(true);
  });

  test('matchesPayload compara o hash', () => {
    const tx = makeTx(Kind.Bet, { payloadHash: 'abc' });
    expect(tx.matchesPayload('abc')).toBe(true);
    expect(tx.matchesPayload('abd')).toBe(false);
  });

  test('direção do lançamento por tipo', () => {
    expect(makeTx(Kind.Bet).ledgerDirectionFor()).toBe(LedgerDirection.Debit);
    expect(makeTx(Kind.Win).ledgerDirectionFor()).toBe(LedgerDirection.Credit);
    expect(makeTx(Kind.Refund, { referenceExternalTransactionId: 'b' }).ledgerDirectionFor()).toBe(
      LedgerDirection.Credit,
    );
    expect(() => makeTx(Kind.Loss).ledgerDirectionFor()).toThrow(InvalidArgumentError);
  });

  test('ROLLBACK inverte a direção da referência', () => {
    const rollback = makeTx(Kind.Rollback, { referenceExternalTransactionId: 'x' });
    expect(rollback.ledgerDirectionFor(makeTx(Kind.Bet))).toBe(LedgerDirection.Credit);
    expect(rollback.ledgerDirectionFor(makeTx(Kind.Win))).toBe(LedgerDirection.Debit);
    expect(
      rollback.ledgerDirectionFor(makeTx(Kind.Refund, { referenceExternalTransactionId: 'b' })),
    ).toBe(LedgerDirection.Debit);
    expect(() => rollback.ledgerDirectionFor()).toThrow(InvalidArgumentError);
    expect(() => rollback.ledgerDirectionFor(makeTx(Kind.Loss))).toThrow(InvalidArgumentError);
  });
});

describe('WagerTransaction.opening', () => {
  test('cria a transação interna de abertura', () => {
    const tx = WagerTransaction.opening({ walletId: WALLET, playerId: PLAYER, money: brl('1000.00'), at: T0 });
    expect(tx.kind).toBe(Kind.Opening);
    expect(tx.providerId).toBe('internal');
    expect(tx.idempotencyKey).toBe(`internal:opening:${WALLET}`);
    expect(tx.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(tx.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
  });

  test('valor zero é recusado (wallet sem saldo inicial não tem OPENING)', () => {
    expect(() => WagerTransaction.opening({ walletId: WALLET, playerId: PLAYER, money: brl('0.00'), at: T0 })).toThrow(
      InvalidArgumentError,
    );
  });
});
