import { afterEach, describe, expect, test } from 'bun:test';
import { applyWagerTransaction } from '../../../../src/domain/wagering/wager-processor.ts';
import {
  WagerTransactionKind as Kind,
  WagerTransactionStatus as Status,
  type WagerTransaction,
} from '../../../../src/domain/wagering/wager-transaction.ts';
import { FailureCode } from '../../../../src/domain/wagering/failure-code.ts';
import { LedgerDirection, type WalletLedgerEntry } from '../../../../src/domain/wallet/wallet-ledger-entry.ts';
import type { Wallet } from '../../../../src/domain/wallet/wallet.ts';
import { InvalidArgumentError } from '../../../../src/domain/shared/domain-error.ts';
import { T0, brl, ledgerBalance, makeTx, openWallet, processTx } from '../fixtures.ts';

/**
 * Toda wallet criada por `scenario()` é conferida no fim de cada teste:
 * saldo materializado == saldo reconstruído pelo ledger, e nunca negativo.
 */
const opened: Array<{ wallet: Wallet; ledger: WalletLedgerEntry[] }> = [];
function scenario(initial = '100.00') {
  const s = openWallet(initial);
  opened.push(s);
  return s;
}
afterEach(() => {
  for (const { wallet, ledger } of opened.splice(0)) {
    expect(wallet.balance.equals(ledgerBalance(ledger))).toBe(true);
    expect(wallet.balance.isNegative()).toBe(false);
  }
});

/** BET já processada, pronta para ser referenciada. */
function processedBet(wallet: Wallet, ledger: WalletLedgerEntry[], amount = '25.00', extra = {}) {
  const bet = makeTx(Kind.Bet, { amount, ...extra });
  expect(processTx(wallet, ledger, bet).status).toBe(Status.Processed);
  return bet;
}

describe('BET', () => {
  test('debita, gera 1 lançamento DEBIT e fica PROCESSED', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = makeTx(Kind.Bet, { amount: '25.00' });
    const out = processTx(wallet, ledger, bet);
    expect(out.status).toBe(Status.Processed);
    expect(out.balance.equals(brl('75.00'))).toBe(true);
    expect(bet.status).toBe(Status.Processed);
    expect(bet.processedAt).toEqual(T0);
    expect(ledger.at(-1)?.direction).toBe(LedgerDirection.Debit);
    expect(ledger.at(-1)?.transactionId).toBe(bet.id);
    expect(wallet.version).toBe(2);
  });

  test('saldo insuficiente: REJECTED com INSUFFICIENT_FUNDS, sem lançamento e sem mudar version', () => {
    const { wallet, ledger } = scenario('20.00');
    const bet = makeTx(Kind.Bet, { amount: '80.00' });
    const out = processTx(wallet, ledger, bet);
    expect(out).toMatchObject({ status: Status.Rejected, failureCode: FailureCode.InsufficientFunds });
    expect(bet.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(wallet.balance.equals(brl('20.00'))).toBe(true);
    expect(wallet.version).toBe(1);
    expect(ledger).toHaveLength(1); // só a abertura
  });

  test('cenário da seção 8 (em sequência): 100.00 e duas apostas de 80.00', () => {
    const { wallet, ledger } = scenario('100.00');
    const first = processTx(wallet, ledger, makeTx(Kind.Bet, { amount: '80.00' }));
    const second = processTx(wallet, ledger, makeTx(Kind.Bet, { amount: '80.00' }));
    expect(first.status).toBe(Status.Processed);
    expect(second).toMatchObject({ status: Status.Rejected, failureCode: FailureCode.InsufficientFunds });
    expect(wallet.balance.equals(brl('20.00'))).toBe(true);
    expect(ledger.filter((e) => e.direction === LedgerDirection.Debit)).toHaveLength(1);
  });
});

describe('WIN', () => {
  test('credita sem referência', () => {
    const { wallet, ledger } = scenario('100.00');
    const out = processTx(wallet, ledger, makeTx(Kind.Win, { amount: '75.00' }));
    expect(out.status).toBe(Status.Processed);
    expect(wallet.balance.equals(brl('175.00'))).toBe(true);
    expect(ledger.at(-1)?.direction).toBe(LedgerDirection.Credit);
  });

  test('credita referenciando a BET da rodada e guarda o id interno da referência', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger);
    const win = makeTx(Kind.Win, { amount: '75.00', referenceExternalTransactionId: bet.externalTransactionId });
    expect(processTx(wallet, ledger, win, { reference: bet }).status).toBe(Status.Processed);
    expect(win.referenceTransactionId).toBe(bet.id);
    expect(wallet.balance.equals(brl('150.00'))).toBe(true);
  });

  test('pode ter valor diferente da BET (prêmio)', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger, '10.00');
    const win = makeTx(Kind.Win, { amount: '500.00', referenceExternalTransactionId: bet.externalTransactionId });
    expect(processTx(wallet, ledger, win, { reference: bet }).status).toBe(Status.Processed);
  });

  test('referência de outra rodada é rejeitada', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger, '25.00', { roundId: 'round-1' });
    const win = makeTx(Kind.Win, { roundId: 'round-2', referenceExternalTransactionId: bet.externalTransactionId });
    expect(processTx(wallet, ledger, win, { reference: bet })).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.ReferenceMismatch,
    });
  });

  test.each([Kind.Win, Kind.Loss])('%s de aposta já estornada: REFERENCE_REVERSED, sem crédito', (kind) => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger, '25.00');
    const versionBefore = wallet.version;
    const tx = makeTx(kind, { amount: '50.00', referenceExternalTransactionId: bet.externalTransactionId });
    expect(processTx(wallet, ledger, tx, { reference: bet, referenceAlreadyReversed: true })).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.ReferenceReversed,
    });
    expect(wallet.version).toBe(versionBefore);
  });
});

describe('LOSS', () => {
  test('PROCESSED sem mover saldo, sem lançamento e sem subir version', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger);
    const versionBefore = wallet.version;
    const loss = makeTx(Kind.Loss, { amount: '0.00', referenceExternalTransactionId: bet.externalTransactionId });
    const out = processTx(wallet, ledger, loss, { reference: bet });
    expect(out.status).toBe(Status.Processed);
    if (out.status === Status.Processed) expect(out.entry).toBeUndefined();
    expect(wallet.balance.equals(brl('75.00'))).toBe(true);
    expect(wallet.version).toBe(versionBefore);
    expect(ledger).toHaveLength(2); // abertura + BET
  });

  test('sem referência também é aceita', () => {
    const { wallet, ledger } = scenario('100.00');
    expect(processTx(wallet, ledger, makeTx(Kind.Loss, { amount: '25.00' })).status).toBe(Status.Processed);
    expect(wallet.version).toBe(1);
  });
});

describe('REFUND', () => {
  test('devolve uma BET processada: CREDIT do mesmo valor', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger, '25.00');
    const refund = makeTx(Kind.Refund, { amount: '25.00', referenceExternalTransactionId: bet.externalTransactionId });
    expect(processTx(wallet, ledger, refund, { reference: bet }).status).toBe(Status.Processed);
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
    expect(ledger.at(-1)?.direction).toBe(LedgerDirection.Credit);
    expect(refund.referenceTransactionId).toBe(bet.id);
  });

  test('só referencia BET: REFUND de WIN é rejeitado', () => {
    const { wallet, ledger } = scenario('100.00');
    const win = makeTx(Kind.Win, { amount: '25.00' });
    processTx(wallet, ledger, win);
    const refund = makeTx(Kind.Refund, { amount: '25.00', referenceExternalTransactionId: win.externalTransactionId });
    expect(processTx(wallet, ledger, refund, { reference: win })).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.ReferenceKindNotAllowed,
    });
  });

  test('valor diferente da BET é rejeitado (reversão parcial fora de escopo)', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger, '25.00');
    const refund = makeTx(Kind.Refund, { amount: '10.00', referenceExternalTransactionId: bet.externalTransactionId });
    expect(processTx(wallet, ledger, refund, { reference: bet })).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.AmountMismatch,
    });
  });

  test('uma única vez: referência já revertida é rejeitada com ALREADY_REVERSED', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger, '25.00');
    const second = makeTx(Kind.Refund, { amount: '25.00', referenceExternalTransactionId: bet.externalTransactionId });
    expect(processTx(wallet, ledger, second, { reference: bet, referenceAlreadyReversed: true })).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.AlreadyReversed,
    });
    expect(wallet.balance.equals(brl('75.00'))).toBe(true);
  });

  test('BET rejeitada não pode ser devolvida: REFERENCE_NOT_PROCESSED', () => {
    const { wallet, ledger } = scenario('10.00');
    const bet = makeTx(Kind.Bet, { amount: '25.00' });
    processTx(wallet, ledger, bet);
    expect(bet.status).toBe(Status.Rejected);
    const refund = makeTx(Kind.Refund, { amount: '25.00', referenceExternalTransactionId: bet.externalTransactionId });
    expect(processTx(wallet, ledger, refund, { reference: bet })).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.ReferenceNotProcessed,
    });
    expect(wallet.balance.equals(brl('10.00'))).toBe(true);
  });
});

describe('ROLLBACK', () => {
  test('de BET: credita o valor de volta', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger, '25.00');
    const rb = makeTx(Kind.Rollback, { amount: '25.00', referenceExternalTransactionId: bet.externalTransactionId });
    expect(processTx(wallet, ledger, rb, { reference: bet }).status).toBe(Status.Processed);
    expect(ledger.at(-1)?.direction).toBe(LedgerDirection.Credit);
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
  });

  test('de WIN: debita o valor creditado', () => {
    const { wallet, ledger } = scenario('100.00');
    const win = makeTx(Kind.Win, { amount: '50.00' });
    processTx(wallet, ledger, win);
    const rb = makeTx(Kind.Rollback, { amount: '50.00', referenceExternalTransactionId: win.externalTransactionId });
    expect(processTx(wallet, ledger, rb, { reference: win }).status).toBe(Status.Processed);
    expect(ledger.at(-1)?.direction).toBe(LedgerDirection.Debit);
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
  });

  test('de REFUND: debita o valor devolvido', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger, '25.00');
    const refund = makeTx(Kind.Refund, { amount: '25.00', referenceExternalTransactionId: bet.externalTransactionId });
    processTx(wallet, ledger, refund, { reference: bet });
    const rb = makeTx(Kind.Rollback, { amount: '25.00', referenceExternalTransactionId: refund.externalTransactionId });
    expect(processTx(wallet, ledger, rb, { reference: refund }).status).toBe(Status.Processed);
    expect(ledger.at(-1)?.direction).toBe(LedgerDirection.Debit);
    expect(wallet.balance.equals(brl('75.00'))).toBe(true);
  });

  test('reversão que deixaria saldo negativo: REVERSAL_WOULD_OVERDRAW, distinto de INSUFFICIENT_FUNDS', () => {
    const { wallet, ledger } = scenario('0.00');
    const win = makeTx(Kind.Win, { amount: '50.00' });
    processTx(wallet, ledger, win);
    processedBet(wallet, ledger, '40.00'); // o jogador já apostou parte do prêmio
    const rb = makeTx(Kind.Rollback, { amount: '50.00', referenceExternalTransactionId: win.externalTransactionId });
    const out = processTx(wallet, ledger, rb, { reference: win });
    expect(out).toMatchObject({ status: Status.Rejected, failureCode: FailureCode.ReversalWouldOverdraw });
    expect(FailureCode.ReversalWouldOverdraw).not.toBe(FailureCode.InsufficientFunds);
    expect(rb.status).toBe(Status.Rejected); // auditável: fica registrada
    expect(wallet.balance.equals(brl('10.00'))).toBe(true);
  });

  test.each([Kind.Loss, Kind.Rollback])('não referencia %s', (refKind) => {
    const { wallet, ledger } = scenario('100.00');
    const ref =
      refKind === Kind.Rollback
        ? (() => {
            const bet = processedBet(wallet, ledger);
            const rb = makeTx(Kind.Rollback, { referenceExternalTransactionId: bet.externalTransactionId });
            processTx(wallet, ledger, rb, { reference: bet });
            return rb;
          })()
        : (() => {
            const loss = makeTx(Kind.Loss);
            processTx(wallet, ledger, loss);
            return loss;
          })();
    const rb = makeTx(Kind.Rollback, { referenceExternalTransactionId: ref.externalTransactionId });
    expect(processTx(wallet, ledger, rb, { reference: ref })).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.ReferenceKindNotAllowed,
    });
  });

  test('uma única vez', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger, '25.00');
    const rb = makeTx(Kind.Rollback, { amount: '25.00', referenceExternalTransactionId: bet.externalTransactionId });
    expect(processTx(wallet, ledger, rb, { reference: bet, referenceAlreadyReversed: true })).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.AlreadyReversed,
    });
  });
});

describe('Referência fora de ordem', () => {
  test('referência ausente: PENDING_REFERENCE, sem tocar no saldo', () => {
    const { wallet, ledger } = scenario('100.00');
    const rb = makeTx(Kind.Rollback, { amount: '25.00', referenceExternalTransactionId: 'bet-not-yet' });
    const out = processTx(wallet, ledger, rb, { reference: undefined });
    expect(out.status).toBe(Status.PendingReference);
    expect(rb.status).toBe(Status.PendingReference);
    expect(wallet.version).toBe(1);
  });

  test('reprocessamento quando a referência chega: PENDING_REFERENCE → PROCESSED', () => {
    const { wallet, ledger } = scenario('100.00');
    const refund = makeTx(Kind.Refund, { amount: '25.00', referenceExternalTransactionId: 'bet-late' });
    processTx(wallet, ledger, refund, { reference: undefined });
    // Ainda sem referência numa segunda tentativa: continua pendente, sem erro de transição.
    expect(processTx(wallet, ledger, refund, { reference: undefined }).status).toBe(Status.PendingReference);

    const bet = processedBet(wallet, ledger, '25.00', { externalTransactionId: 'bet-late' });
    expect(processTx(wallet, ledger, refund, { reference: bet }).status).toBe(Status.Processed);
    expect(wallet.balance.equals(brl('100.00'))).toBe(true);
  });

  test('referência existe mas ainda não foi processada: aguarda', () => {
    const { wallet, ledger } = scenario('100.00');
    const pendingBet = makeTx(Kind.Bet, { amount: '25.00' });
    const refund = makeTx(Kind.Refund, { amount: '25.00', referenceExternalTransactionId: pendingBet.externalTransactionId });
    expect(processTx(wallet, ledger, refund, { reference: pendingBet }).status).toBe(Status.PendingReference);
  });
});

describe('Conflito de moeda e de dono', () => {
  test('operação em USD numa wallet BRL: REJECTED com CURRENCY_MISMATCH, sem lançamento', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = makeTx(Kind.Bet, { amount: '10.00', currency: 'USD' });
    expect(processTx(wallet, ledger, bet)).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.CurrencyMismatch,
    });
    expect(wallet.version).toBe(1);
    expect(ledger).toHaveLength(1);
  });

  test('playerId que não é dono da wallet: WALLET_MISMATCH', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = makeTx(Kind.Bet, { playerId: 'someone-else' });
    expect(processTx(wallet, ledger, bet)).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.WalletMismatch,
    });
  });

  test('referência de outro jogador: REFERENCE_MISMATCH', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger);
    const foreign = makeTx(Kind.Bet, { playerId: 'other', externalTransactionId: 'x' });
    foreign.markProcessed(undefined, T0);
    const refund = makeTx(Kind.Refund, { referenceExternalTransactionId: 'x' });
    expect(processTx(wallet, ledger, refund, { reference: foreign })).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.ReferenceMismatch,
    });
    expect(bet.status).toBe(Status.Processed);
  });
});

describe('Guardas de programação', () => {
  test('transação já terminal não é reaplicada (evita débito duplicado)', () => {
    const { wallet, ledger } = scenario('100.00');
    const bet = processedBet(wallet, ledger);
    expect(() => applyWagerTransaction({ transaction: bet, wallet, at: T0 })).toThrow(InvalidArgumentError);
    expect(ledger.filter((e) => e.transactionId === bet.id)).toHaveLength(1);
  });

  test('wallet diferente da transação é erro de programação', () => {
    const { wallet } = scenario('100.00');
    const bet: WagerTransaction = makeTx(Kind.Bet, { walletId: 'another-wallet' });
    expect(() => applyWagerTransaction({ transaction: bet, wallet, at: T0 })).toThrow(InvalidArgumentError);
  });
});

describe('Limite de saldo', () => {
  test('WIN que estouraria o armazenamento: BALANCE_LIMIT_EXCEEDED, sem tocar o saldo', () => {
    const { wallet, ledger } = scenario('999999999999999999.00');
    const win = makeTx(Kind.Win, { amount: '1.00' });
    expect(processTx(wallet, ledger, win)).toMatchObject({
      status: Status.Rejected,
      failureCode: FailureCode.BalanceLimitExceeded,
    });
    expect(wallet.version).toBe(1);
  });
});

describe('Propriedades sob sequências aleatórias', () => {
  /** PRNG determinístico (mulberry32): a mesma semente reproduz a mesma sequência. */
  function rng(seed: number) {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  test.each(Array.from({ length: 25 }, (_, i) => i + 1))('semente %d: 200 operações mantêm as invariantes', (seed) => {
    const rand = rng(seed);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const amount = () => `${Math.floor(rand() * 60)}.${String(Math.floor(rand() * 100)).padStart(2, '0')}`;

    const { wallet, ledger } = scenario(amount() === '0.00' ? '10.00' : '50.00');
    const all: WagerTransaction[] = [];
    const reversed = new Set<string>();
    const byExternal = new Map<string, WagerTransaction>();

    for (let step = 0; step < 200; step++) {
      const processed = all.filter((t) => t.status === Status.Processed);
      const kind = pick([Kind.Bet, Kind.Bet, Kind.Win, Kind.Loss, Kind.Refund, Kind.Rollback]);
      const target = processed.length && rand() < 0.85 ? pick(processed) : pick(all.length ? all : [undefined]);
      let tx: WagerTransaction;
      try {
        tx =
          kind === Kind.Refund || kind === Kind.Rollback
            ? makeTx(kind, {
                // às vezes valor certo, às vezes errado; às vezes referência inexistente
                amount: target && rand() < 0.8 ? target.money.toJSON().amount : amount(),
                referenceExternalTransactionId: target?.externalTransactionId ?? `missing-${step}`,
              })
            : makeTx(kind, { amount: kind === Kind.Loss ? amount() : amount() === '0.00' ? '0.01' : amount() });
      } catch {
        continue; // valor zero em tipo que exige positivo: recusado na criação, ok
      }
      const reference = tx.referenceExternalTransactionId ? byExternal.get(tx.referenceExternalTransactionId) : undefined;
      const before = wallet.balance;
      const versionBefore = wallet.version;
      const out = processTx(wallet, ledger, tx, {
        reference,
        referenceAlreadyReversed: reference ? reversed.has(reference.id) : false,
      });
      all.push(tx);
      byExternal.set(tx.externalTransactionId, tx);

      // Invariantes depois de cada passo
      expect(wallet.balance.isNegative()).toBe(false);
      expect(wallet.balance.equals(ledgerBalance(ledger))).toBe(true);
      expect(wallet.version).toBe(ledger.length);
      if (out.status !== Status.Processed || !out.entry) {
        expect(wallet.balance.equals(before)).toBe(true); // rejeição/pendência/LOSS não mexe no saldo
        expect(wallet.version).toBe(versionBefore);
      }
      if (out.status === Status.Processed && tx.requiresReference()) {
        expect(reversed.has(reference!.id)).toBe(false); // nunca reverte duas vezes
        reversed.add(reference!.id);
      }
    }
    // Um lançamento por transação, no máximo.
    expect(new Set(ledger.map((e) => e.transactionId)).size).toBe(ledger.length);
  });
});

describe('Rodada completa', () => {
  test('BET → WIN → ROLLBACK do WIN → REFUND da BET: saldo e ledger batem a cada passo', () => {
    const { wallet, ledger } = scenario('1000.00');
    const bet = processedBet(wallet, ledger, '50.00');
    const win = makeTx(Kind.Win, { amount: '75.00', referenceExternalTransactionId: bet.externalTransactionId });
    processTx(wallet, ledger, win, { reference: bet });
    const rbWin = makeTx(Kind.Rollback, { amount: '75.00', referenceExternalTransactionId: win.externalTransactionId });
    processTx(wallet, ledger, rbWin, { reference: win });
    const refund = makeTx(Kind.Refund, { amount: '50.00', referenceExternalTransactionId: bet.externalTransactionId });
    processTx(wallet, ledger, refund, { reference: bet });

    expect(wallet.balance.equals(brl('1000.00'))).toBe(true);
    expect(wallet.version).toBe(5);
    expect(ledger.map((e) => e.direction)).toEqual([
      LedgerDirection.Credit, // abertura
      LedgerDirection.Debit, // BET
      LedgerDirection.Credit, // WIN
      LedgerDirection.Debit, // ROLLBACK do WIN
      LedgerDirection.Credit, // REFUND
    ]);
    expect(new Set(ledger.map((e) => e.transactionId)).size).toBe(ledger.length); // 1 lançamento por transação
  });
});
