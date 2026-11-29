import { describe, expect, test } from 'bun:test';
import {
  HouseAccount,
  JournalEntry,
  counterAccountFor,
  walletAccount,
} from '../../../../src/domain/ledger/journal-entry.ts';
import { InvalidLedgerEntryError } from '../../../../src/domain/shared/domain-error.ts';
import { WagerTransactionKind as Kind } from '../../../../src/domain/wagering/wager-transaction.ts';
import { LedgerDirection, WalletLedgerEntry } from '../../../../src/domain/wallet/wallet-ledger-entry.ts';
import { T0, brl, usd } from '../fixtures.ts';

const WALLET = '0192f291-27dd-7d3f-8071-5f8685deef37';

function entry(direction: LedgerDirection, amount: string, before: string, after: string) {
  return WalletLedgerEntry.create({
    walletId: WALLET,
    transactionId: 't-1',
    walletVersion: 2,
    direction,
    money: brl(amount),
    balanceBefore: brl(before),
    balanceAfter: brl(after),
    at: T0,
  });
}

describe('JournalEntry (partidas dobradas)', () => {
  test('BET: a carteira perde, a casa ganha, a soma é zero', () => {
    const j = JournalEntry.forWalletMovement(entry(LedgerDirection.Debit, '25.00', '100.00', '75.00'), HouseAccount.Wagering);
    expect(j.postings.map((p) => [p.account, p.amount.toJSON().amount])).toEqual([
      [walletAccount(WALLET), '-25.00'],
      [HouseAccount.Wagering, '25.00'],
    ]);
    expect(j.isBalanced()).toBe(true);
    expect(j.currency).toBe('BRL');
  });

  test('WIN/REFUND: a carteira ganha, a casa paga', () => {
    const j = JournalEntry.forWalletMovement(entry(LedgerDirection.Credit, '40.00', '75.00', '115.00'), HouseAccount.Wagering);
    expect(j.postings.map((p) => p.amount.toJSON().amount)).toEqual(['40.00', '-40.00']);
    expect(j.isBalanced()).toBe(true);
  });

  test('a contraparte: abertura sai de house:funding; o resto, de house:wagering', () => {
    expect(counterAccountFor(Kind.Opening)).toBe(HouseAccount.Funding);
    for (const k of [Kind.Bet, Kind.Win, Kind.Refund, Kind.Rollback]) expect(counterAccountFor(k)).toBe(HouseAccount.Wagering);
  });

  test.each([
    ['pernas que não somam zero', [brl('25.00').negate(), brl('24.99')], ['wallet:x', HouseAccount.Wagering]],
    ['mesma conta nas duas pernas', [brl('25.00').negate(), brl('25.00')], [HouseAccount.Wagering, HouseAccount.Wagering]],
    ['moedas diferentes', [brl('25.00').negate(), usd('25.00')], ['wallet:x', HouseAccount.Wagering]],
    ['perna zero', [brl('0.00'), brl('0.00')], ['wallet:x', HouseAccount.Wagering]],
  ] as const)('recusa (rehydrate também confere): %s', (_, [a, b], [accA, accB]) => {
    expect(() =>
      JournalEntry.rehydrate({
        id: 'j',
        ledgerEntryId: 'e',
        transactionId: 't',
        postings: [
          { account: accA, amount: a },
          { account: accB, amount: b },
        ],
        createdAt: T0,
      }),
    ).toThrow(InvalidLedgerEntryError);
  });
});
