import { describe, expect, test } from 'bun:test';
import {
  LedgerDirection,
  WalletLedgerEntry,
  type CreateLedgerEntryProps,
} from '../../../../src/domain/wallet/wallet-ledger-entry.ts';
import { InvalidLedgerEntryError } from '../../../../src/domain/shared/domain-error.ts';
import { T0, brl, usd } from '../fixtures.ts';

const base = (over: Partial<CreateLedgerEntryProps> = {}): CreateLedgerEntryProps => ({
  walletId: 'w-1',
  transactionId: 't-1',
  walletVersion: 2,
  direction: LedgerDirection.Debit,
  money: brl('25.00'),
  balanceBefore: brl('100.00'),
  balanceAfter: brl('75.00'),
  at: T0,
  ...over,
});

describe('WalletLedgerEntry.create', () => {
  test('DEBIT balanceado: 100 − 25 = 75', () => {
    const entry = WalletLedgerEntry.create(base());
    expect(entry.isBalanced()).toBe(true);
    expect(entry.signedAmount().toJSON().amount).toBe('-25.00');
  });

  test('CREDIT balanceado: 100 + 25 = 125', () => {
    const entry = WalletLedgerEntry.create(
      base({ direction: LedgerDirection.Credit, balanceAfter: brl('125.00') }),
    );
    expect(entry.isBalanced()).toBe(true);
    expect(entry.signedAmount().toJSON().amount).toBe('25.00');
  });

  test.each([
    ['aritmética errada', { balanceAfter: brl('80.00') }],
    ['direção trocada', { direction: LedgerDirection.Credit }],
    ['valor zero', { money: brl('0.00'), balanceAfter: brl('100.00') }],
    ['valor negativo', { money: brl('25.00').negate(), balanceAfter: brl('125.00') }],
    ['saldo depois negativo', { money: brl('150.00'), balanceAfter: brl('100.00').subtract(brl('150.00')) }],
    ['moeda do valor diferente', { money: usd('25.00') }],
    ['moeda do saldo diferente', { balanceAfter: usd('75.00') }],
    ['walletVersion zero', { walletVersion: 0 }],
    ['walletVersion fracionária', { walletVersion: 1.5 }],
  ])('rejeita %s', (_, over) => {
    expect(() => WalletLedgerEntry.create(base(over as Partial<CreateLedgerEntryProps>))).toThrow(
      InvalidLedgerEntryError,
    );
  });

  test('gera id UUIDv7 quando não informado', () => {
    expect(WalletLedgerEntry.create(base()).id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('WalletLedgerEntry: imutabilidade estrutural', () => {
  test('não expõe métodos de transição', () => {
    const entry = WalletLedgerEntry.create(base());
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(entry)).filter((m) => m !== 'constructor');
    expect(methods.sort()).toEqual(['isBalanced', 'signedAmount']);
  });

  test('rehydrate reconstrói sem revalidar', () => {
    const entry = WalletLedgerEntry.rehydrate({
      id: 'e-1',
      walletId: 'w-1',
      transactionId: 't-1',
      walletVersion: 2,
      direction: LedgerDirection.Debit,
      money: brl('25.00'),
      balanceBefore: brl('100.00'),
      balanceAfter: brl('80.00'),
      createdAt: T0,
    });
    // Estado inconsistente vindo do banco é reconstruído; isBalanced denuncia.
    expect(entry.isBalanced()).toBe(false);
  });
});
