import { describe, expect, test } from 'bun:test';
import { OutboxMessage, OUTBOX_BACKOFF } from '../../../../src/domain/messaging/outbox-message.ts';
import { InboxMessage } from '../../../../src/domain/messaging/inbox-message.ts';
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../../../../src/domain/messaging/wagering-events.ts';
import { WagerTransactionKind as Kind } from '../../../../src/domain/wagering/wager-transaction.ts';
import { FailureCode } from '../../../../src/domain/wagering/failure-code.ts';
import { InvalidArgumentError } from '../../../../src/domain/shared/domain-error.ts';
import { referenceRetryDelayMs, DEFAULT_REFERENCE_RETRY_POLICY } from '../../../../src/application/reference-retry-policy.ts';
import { T0, brl, makeTx, openWallet } from '../fixtures.ts';

const ctx = { correlationId: 'corr-1', causationId: 'msg-1', occurredAt: T0 };

describe('Eventos de integração', () => {
  test('envelope: eventType e version vêm do tipo; data só com JSON estável', () => {
    const { wallet } = openWallet('100.00');
    const entry = wallet.debit(brl('25.00'), 'tx-1', T0);
    const json = WalletBalanceChanged.from(wallet, entry, ctx).toJSON();
    expect(json).toMatchObject({
      eventType: 'WalletBalanceChanged',
      version: 1,
      aggregateId: wallet.id,
      correlationId: 'corr-1',
      causationId: 'msg-1',
      occurredAt: T0.toISOString(),
      data: {
        walletId: wallet.id,
        transactionId: 'tx-1',
        direction: 'DEBIT',
        money: { amount: '25.00', currency: 'BRL' },
        balanceBefore: { amount: '100.00', currency: 'BRL' },
        balanceAfter: { amount: '75.00', currency: 'BRL' },
        walletVersion: 2,
      },
    });
    // Ida e volta por JSON sem perder nada (nada de instâncias de Money no payload).
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
  });

  test('cada tipo de evento declara seu eventType', () => {
    const tx = makeTx(Kind.Bet);
    const balance = { amount: '10.00', currency: 'BRL' };
    expect(WagerTransactionProcessed.from(tx, balance, ctx).eventType).toBe('WagerTransactionProcessed');
    expect(WagerTransactionPendingReference.from(tx, balance, ctx).eventType).toBe('WagerTransactionPendingReference');
    tx.reject(FailureCode.InsufficientFunds);
    const rejected = WagerTransactionRejected.from(tx, balance, ctx).toJSON();
    expect(rejected.eventType).toBe('WagerTransactionRejected');
    expect(rejected.data.failureCode).toBe('INSUFFICIENT_FUNDS');
  });

  test('cada evento tem eventId próprio; data é congelado', () => {
    const tx = makeTx(Kind.Win);
    const balance = { amount: '1.00', currency: 'BRL' };
    const a = WagerTransactionProcessed.from(tx, balance, ctx);
    const b = WagerTransactionProcessed.from(tx, balance, ctx);
    expect(a.eventId).not.toBe(b.eventId);
    expect(Object.isFrozen(a.data)).toBe(true);
  });

  test('sem causationId, o envelope não carrega a chave', () => {
    const json = WagerTransactionProcessed.from(makeTx(Kind.Loss), { amount: '0.00', currency: 'BRL' }, {
      correlationId: 'c',
      occurredAt: T0,
    }).toJSON();
    expect('causationId' in json).toBe(false);
  });
});

describe('OutboxMessage', () => {
  const event = () => WagerTransactionProcessed.from(makeTx(Kind.Bet), { amount: '1.00', currency: 'BRL' }, ctx);

  test('enqueue usa o eventId como id e o envelope como payload; nasce pendente e vencido', () => {
    const e = event();
    const m = OutboxMessage.enqueue(e);
    expect(m.id).toBe(e.eventId);
    expect(m.payload).toEqual(e.toJSON() as unknown as Record<string, unknown>);
    expect(m.isPending()).toBe(true);
    expect(m.isDue(T0)).toBe(true);
    expect(m.attempts).toBe(0);
  });

  test('scheduleRetry: backoff exponencial com teto', () => {
    const m = OutboxMessage.enqueue(event());
    const delays: number[] = [];
    for (let i = 0; i < 12; i++) {
      m.scheduleRetry(T0);
      delays.push(m.nextAttemptAt!.getTime() - T0.getTime());
    }
    expect(delays.slice(0, 4)).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(Math.max(...delays)).toBe(OUTBOX_BACKOFF.maxMs);
    expect(m.attempts).toBe(12);
    expect(m.isDue(T0)).toBe(false);
    expect(m.isDue(new Date(T0.getTime() + OUTBOX_BACKOFF.maxMs))).toBe(true);
  });

  test('publicada não é mais pendente nem aceita retry', () => {
    const m = OutboxMessage.enqueue(event());
    m.markPublished(T0);
    expect(m.isPending()).toBe(false);
    expect(m.isDue(T0)).toBe(false);
    expect(() => m.markPublished(T0)).toThrow(InvalidArgumentError);
    expect(() => m.scheduleRetry(T0)).toThrow(InvalidArgumentError);
  });
});

describe('InboxMessage', () => {
  test('receive → markProcessed, uma vez só', () => {
    const m = InboxMessage.receive({ messageId: 'msg-1', consumerName: 'c', payloadHash: 'a'.repeat(64), receivedAt: T0 });
    expect(m.isProcessed()).toBe(false);
    m.markProcessed(T0);
    expect(m.isProcessed()).toBe(true);
    expect(() => m.markProcessed(T0)).toThrow(InvalidArgumentError);
  });

  test('messageId vazio é recusado', () => {
    expect(() => InboxMessage.receive({ messageId: '', consumerName: 'c', payloadHash: 'x', receivedAt: T0 })).toThrow(
      InvalidArgumentError,
    );
  });
});

describe('Política de retry de referências', () => {
  test('2 s, 4 s, 8 s ... com teto de 5 min; total ~8,5 min em 8 tentativas', () => {
    const p = DEFAULT_REFERENCE_RETRY_POLICY;
    const delays = Array.from({ length: p.maxAttempts }, (_, i) => referenceRetryDelayMs(p, i));
    expect(delays.slice(0, 3)).toEqual([2_000, 4_000, 8_000]);
    expect(delays.every((d) => d <= p.maxDelayMs)).toBe(true);
    const total = delays.reduce((a, b) => a + b, 0);
    expect(total).toBe(510_000);
  });
});
