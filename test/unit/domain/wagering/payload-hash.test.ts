import { describe, expect, test } from 'bun:test';
import {
  canonicalJson,
  computeWagerPayloadHash,
  type WagerPayload,
} from '../../../../src/domain/wagering/payload-hash.ts';
import { decideIdempotency } from '../../../../src/domain/wagering/idempotency.ts';
import { WagerTransactionKind as Kind } from '../../../../src/domain/wagering/wager-transaction.ts';
import { InvalidArgumentError } from '../../../../src/domain/shared/domain-error.ts';
import { FailureCode } from '../../../../src/domain/wagering/failure-code.ts';
import { PLAYER, WALLET, makeTx } from '../fixtures.ts';

const payload: WagerPayload = {
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  playerId: PLAYER,
  walletId: WALLET,
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  kind: 'BET',
  money: { amount: '25.00', currency: 'BRL' },
};

describe('canonicalJson', () => {
  test('ordena chaves recursivamente e não tem espaços', () => {
    expect(canonicalJson({ b: 1, a: { d: true, c: 'x' } })).toBe('{"a":{"c":"x","d":true},"b":1}');
  });

  test('a ordem de chegada dos campos não muda o resultado', () => {
    expect(canonicalJson({ x: 1, y: 2 })).toBe(canonicalJson({ y: 2, x: 1 }));
  });

  test('omite undefined, preserva null e arrays em ordem', () => {
    expect(canonicalJson({ a: undefined, b: null, c: [3, 1] })).toBe('{"b":null,"c":[3,1]}');
  });

  test('recusa números não finitos', () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow(InvalidArgumentError);
  });
});

describe('computeWagerPayloadHash', () => {
  test('SHA-256 em hex minúsculo, determinístico', () => {
    const h = computeWagerPayloadHash(payload);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(computeWagerPayloadHash({ ...payload })).toBe(h);
  });

  test('ordem dos campos não importa', () => {
    const reversed = Object.fromEntries(Object.entries(payload).reverse()) as unknown as WagerPayload;
    expect(computeWagerPayloadHash(reversed)).toBe(computeWagerPayloadHash(payload));
  });

  test('metadados de transporte não entram no hash', () => {
    const withTransport = { ...payload, idempotencyKey: 'provider-a:transaction-123', messageId: 'msg-1', occurredAt: 'x' };
    expect(computeWagerPayloadHash(withTransport)).toBe(computeWagerPayloadHash(payload));
  });

  test.each([
    ['valor', { money: { amount: '25.01', currency: 'BRL' } }],
    ['moeda', { money: { amount: '25.00', currency: 'USD' } }],
    ['tipo', { kind: 'WIN' }],
    ['rodada', { roundId: 'round-988' }],
    ['jogador', { playerId: 'other' }],
    ['referência', { referenceExternalTransactionId: 'bet-1' }],
  ])('mudar %s muda o hash', (_, change) => {
    expect(computeWagerPayloadHash({ ...payload, ...change })).not.toBe(computeWagerPayloadHash(payload));
  });
});

describe('Idempotency-Key com payload divergente', () => {
  const hashOf = (p: WagerPayload) => computeWagerPayloadHash(p);

  test('sem transação anterior: nova', () => {
    expect(decideIdempotency(undefined, hashOf(payload)).kind).toBe('new');
  });

  test('mesma key e mesmo payload: replay da original', () => {
    const original = makeTx(Kind.Bet, { externalTransactionId: 'transaction-123', payloadHash: hashOf(payload) });
    const decision = decideIdempotency(original, hashOf({ ...payload }));
    expect(decision.kind).toBe('replay');
    if (decision.kind === 'replay') expect(decision.original).toBe(original);
  });

  test('mesma key com payload diferente: conflito, não replay', () => {
    const original = makeTx(Kind.Bet, { externalTransactionId: 'transaction-123', payloadHash: hashOf(payload) });
    const changed = { ...payload, money: { amount: '50.00', currency: 'BRL' } };
    expect(decideIdempotency(original, hashOf(changed)).kind).toBe('conflict');
  });

  test('o status da original não muda a decisão: rejeitada continua sendo replay', () => {
    const original = makeTx(Kind.Bet, { payloadHash: hashOf(payload) });
    original.reject(FailureCode.InsufficientFunds);
    expect(decideIdempotency(original, hashOf(payload)).kind).toBe('replay');
  });
});
