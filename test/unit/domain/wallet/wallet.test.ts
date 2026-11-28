import { describe, expect, test } from 'bun:test';
import { Wallet } from '../../../../src/domain/wallet/wallet.ts';
import { LedgerDirection } from '../../../../src/domain/wallet/wallet-ledger-entry.ts';
import {
  BalanceLimitExceededError,
  CurrencyMismatchError,
  InsufficientFundsError,
  InvalidArgumentError,
} from '../../../../src/domain/shared/domain-error.ts';
import { Money } from '../../../../src/domain/shared/money.ts';
import { PLAYER, T0, WALLET, brl, ledgerBalance, openWallet, usd } from '../fixtures.ts';

const later = new Date(T0.getTime() + 1_000);

describe('Wallet.open', () => {
  test('saldo inicial positivo: version 1 e lançamento CREDIT de abertura 0 → saldo', () => {
    const { wallet, openingEntry } = Wallet.open({
      id: WALLET,
      playerId: PLAYER,
      initialBalance: brl('1000.00'),
      openingTransactionId: 'opening-tx',
      at: T0,
    });
    expect(wallet.version).toBe(1);
    expect(wallet.balance.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });
    expect(wallet.currency).toBe('BRL');
    expect(openingEntry?.direction).toBe(LedgerDirection.Credit);
    expect(openingEntry?.balanceBefore.isZero()).toBe(true);
    expect(openingEntry?.balanceAfter.equals(brl('1000.00'))).toBe(true);
    expect(openingEntry?.transactionId).toBe('opening-tx');
    expect(openingEntry?.walletVersion).toBe(1);
  });

  test('saldo inicial zero: sem lançamento, sem exigir transação de abertura', () => {
    const { wallet, openingEntry } = Wallet.open({ id: WALLET, playerId: PLAYER, initialBalance: brl('0.00'), at: T0 });
    expect(openingEntry).toBeUndefined();
    expect(wallet.version).toBe(1);
  });

  test('saldo inicial positivo sem transação de abertura é recusado', () => {
    expect(() => Wallet.open({ id: WALLET, playerId: PLAYER, initialBalance: brl('10.00'), at: T0 })).toThrow(
      InvalidArgumentError,
    );
  });

  test('saldo inicial negativo é recusado', () => {
    expect(() =>
      Wallet.open({ id: WALLET, playerId: PLAYER, initialBalance: brl('10.00').negate(), openingTransactionId: 'o', at: T0 }),
    ).toThrow(InvalidArgumentError);
  });

  test.each([['id', { id: '' }], ['playerId', { playerId: ' ' }]])('%s vazio é recusado', (_, over) => {
    expect(() =>
      Wallet.open({ id: WALLET, playerId: PLAYER, initialBalance: brl('0.00'), at: T0, ...over }),
    ).toThrow(InvalidArgumentError);
  });
});

describe('Wallet.debit e credit', () => {
  test('debit reduz o saldo, sobe a version e devolve o lançamento', () => {
    const { wallet } = openWallet('100.00');
    const entry = wallet.debit(brl('80.00'), 'bet-1', later);
    expect(wallet.balance.equals(brl('20.00'))).toBe(true);
    expect(wallet.version).toBe(2);
    expect(wallet.updatedAt).toEqual(later);
    expect(entry.direction).toBe(LedgerDirection.Debit);
    expect(entry.balanceBefore.equals(brl('100.00'))).toBe(true);
    expect(entry.balanceAfter.equals(brl('20.00'))).toBe(true);
    expect(entry.transactionId).toBe('bet-1');
  });

  test('credit aumenta o saldo e sobe a version', () => {
    const { wallet } = openWallet('100.00');
    wallet.credit(brl('0.01'), 'win-1', later);
    expect(wallet.balance.equals(brl('100.01'))).toBe(true);
    expect(wallet.version).toBe(2);
  });

  test('debitar exatamente o saldo deixa zero', () => {
    const { wallet } = openWallet('100.00');
    wallet.debit(brl('100.00'), 'bet-1', later);
    expect(wallet.balance.isZero()).toBe(true);
  });

  test('saldo nunca negativo: débito maior que o saldo lança e não muda nada', () => {
    const { wallet } = openWallet('100.00');
    expect(() => wallet.debit(brl('100.01'), 'bet-1', later)).toThrow(InsufficientFundsError);
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
    expect(wallet.version).toBe(1);
    expect(wallet.updatedAt).toEqual(T0);
  });

  test.each([
    ['zero', brl('0.00')],
    ['negativo', brl('5.00').negate()],
  ])('movimento %s é recusado sem mudar a version', (_, money) => {
    const { wallet } = openWallet('100.00');
    expect(() => wallet.credit(money, 'x', later)).toThrow(InvalidArgumentError);
    expect(() => wallet.debit(money, 'x', later)).toThrow(InvalidArgumentError);
    expect(wallet.version).toBe(1);
  });

  test('moeda diferente da wallet lança CurrencyMismatchError e não muda nada', () => {
    const { wallet } = openWallet('100.00');
    expect(() => wallet.credit(usd('10.00'), 'x', later)).toThrow(CurrencyMismatchError);
    expect(() => wallet.debit(usd('10.00'), 'x', later)).toThrow(CurrencyMismatchError);
    expect(() => wallet.canDebit(usd('10.00'))).toThrow(CurrencyMismatchError);
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
    expect(wallet.version).toBe(1);
  });

  test('crédito que estouraria o limite de armazenamento é recusado sem mudar nada', () => {
    const { wallet } = openWallet('999999999999999999.00');
    expect(wallet.canCredit(brl('0.99'))).toBe(true);
    expect(wallet.canCredit(brl('1.00'))).toBe(false);
    expect(() => wallet.credit(brl('1.00'), 'x', later)).toThrow(BalanceLimitExceededError);
    expect(wallet.version).toBe(1);
    wallet.credit(brl('0.99'), 'y', later);
    expect(wallet.balance.toJSON().amount).toBe('999999999999999999.99');
  });

  test('canDebit não altera estado', () => {
    const { wallet } = openWallet('100.00');
    expect(wallet.canDebit(brl('100.00'))).toBe(true);
    expect(wallet.canDebit(brl('100.01'))).toBe(false);
    expect(wallet.version).toBe(1);
  });
});

describe('Wallet: invariante saldo == ledger', () => {
  test('sequência de movimentos: saldo sempre igual à soma do ledger e version = 1 + movimentos', () => {
    const { wallet, ledger } = openWallet('1000.00');
    const moves: Array<['debit' | 'credit', string]> = [
      ['debit', '50.00'],
      ['credit', '75.00'],
      ['debit', '50.00'],
      ['credit', '50.00'],
      ['debit', '1025.00'],
      ['credit', '0.01'],
    ];
    for (const [op, amount] of moves) {
      ledger.push(op === 'debit' ? wallet.debit(brl(amount), `t-${amount}`, later) : wallet.credit(brl(amount), `t-${amount}`, later));
      expect(wallet.balance.equals(ledgerBalance(ledger))).toBe(true);
      expect(wallet.balance.isNegative()).toBe(false);
    }
    expect(wallet.version).toBe(1 + moves.length);
    expect(ledger.every((e) => e.isBalanced())).toBe(true);
    // Um lançamento por versão, em sequência: abertura = 1, depois 2, 3, ...
    expect(ledger.map((e) => e.walletVersion)).toEqual(ledger.map((_, i) => i + 1));
    expect(ledger.at(-1)?.walletVersion).toBe(wallet.version);
    // Encadeamento: o "depois" de cada lançamento é o "antes" do próximo.
    for (let i = 1; i < ledger.length; i++) {
      expect(ledger[i]!.balanceBefore.equals(ledger[i - 1]!.balanceAfter)).toBe(true);
    }
  });
});

describe('Wallet.rehydrate', () => {
  test('reconstrói o estado como está, sem revalidar', () => {
    const wallet = Wallet.rehydrate({
      id: WALLET,
      playerId: PLAYER,
      currency: 'BRL',
      balance: brl('975.00'),
      version: 8,
      createdAt: T0,
      updatedAt: later,
    });
    expect(wallet.version).toBe(8);
    expect(wallet.balance.equals(brl('975.00'))).toBe(true);
    wallet.debit(brl('25.00'), 'bet', later);
    expect(wallet.version).toBe(9);
  });

  test('saldo exposto é imutável: mexer no Money devolvido não muda a wallet', () => {
    const { wallet } = openWallet('100.00');
    const b = wallet.balance;
    b.add(brl('50.00'));
    expect(wallet.balance.equals(Money.from({ amount: '100.00', currency: 'BRL' }))).toBe(true);
  });
});
