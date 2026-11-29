import { describe, expect, test } from 'bun:test';
import { Money } from '../../../../src/domain/shared/money.ts';
import {
  CurrencyMismatchError,
  InvalidCurrencyError,
  InvalidMoneyError,
} from '../../../../src/domain/shared/domain-error.ts';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });
const usd = (amount: string) => Money.from({ amount, currency: 'USD' });

describe('Money.from: entradas válidas', () => {
  test.each(['0.00', '0.01', '25.00', '1000.50', '999999999999999999.99'])('aceita "%s"', (amount) => {
    expect(brl(amount).toJSON()).toEqual({ amount, currency: 'BRL' });
  });
});

describe('Money.from: entradas inválidas', () => {
  test.each([
    ['string vazia', ''],
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
    ['notação científica', '1e5'],
    ['notação científica com casas', '1.00e2'],
    ['negativo', '-25.00'],
    ['sinal de mais', '+25.00'],
    ['mais de 2 casas', '10.123'],
    ['menos de 2 casas', '25.5'],
    ['sem casas decimais', '25'],
    ['vírgula decimal', '25,00'],
    ['separador de milhar', '1,000.00'],
    ['zero à esquerda', '025.00'],
    ['espaços', ' 25.00 '],
    ['só ponto', '.50'],
    ['hexadecimal', '0x10'],
    ['acima de numeric(20,2)', '1000000000000000000.00'],
  ])('rejeita %s ("%s")', (_, amount) => {
    expect(() => brl(amount)).toThrow(InvalidMoneyError);
  });

  test('rejeita amount que não é string (ex.: number vindo de JSON)', () => {
    expect(() => Money.from({ amount: 25 as unknown as string, currency: 'BRL' })).toThrow(InvalidMoneyError);
  });

  test('não arredonda: 10.125 é rejeitado em vez de virar 10.13 ou 10.12', () => {
    expect(() => brl('10.125')).toThrow(InvalidMoneyError);
  });

  test.each(['brl', 'BR', 'BRLL', '', '123', 'R$'])('rejeita moeda "%s"', (currency) => {
    expect(() => Money.from({ amount: '1.00', currency })).toThrow(InvalidCurrencyError);
  });
});

describe('Money: aritmética exata', () => {
  test('0.10 + 0.20 = 0.30 (sem erro de ponto flutuante)', () => {
    expect(brl('0.10').add(brl('0.20')).equals(brl('0.30'))).toBe(true);
  });

  test('soma e subtrai valores grandes sem perder precisão', () => {
    const big = brl('999999999999999999.99');
    expect(big.subtract(brl('0.01')).toJSON().amount).toBe('999999999999999999.98');
    expect(big.add(brl('0.01')).toJSON().amount).toBe('1000000000000000000.00');
  });

  test('subtract pode produzir negativo internamente', () => {
    const result = brl('20.00').subtract(brl('80.00'));
    expect(result.isNegative()).toBe(true);
    expect(result.toJSON()).toEqual({ amount: '-60.00', currency: 'BRL' });
  });

  test('negate inverte o sinal e preserva a moeda', () => {
    expect(brl('25.00').negate().toJSON()).toEqual({ amount: '-25.00', currency: 'BRL' });
    expect(brl('25.00').negate().negate().equals(brl('25.00'))).toBe(true);
    expect(Money.zero('BRL').negate().isZero()).toBe(true);
  });

  test('negativos com centavos formatam corretamente', () => {
    expect(brl('0.00').subtract(brl('0.05')).toString()).toBe('-0.05 BRL');
  });
});

describe('Money: limite de armazenamento', () => {
  test('o maior valor aceito não excede o limite; somar 0.01 excede', () => {
    const max = brl('999999999999999999.99');
    expect(max.exceedsStorageLimit()).toBe(false);
    expect(max.add(brl('0.01')).exceedsStorageLimit()).toBe(true);
    expect(max.negate().exceedsStorageLimit()).toBe(false);
    expect(max.negate().subtract(brl('0.01')).exceedsStorageLimit()).toBe(true);
  });
});

describe('Money: imutabilidade', () => {
  test('operações devolvem nova instância e não alteram a original', () => {
    const original = brl('100.00');
    const sum = original.add(brl('1.00'));
    const diff = original.subtract(brl('1.00'));
    const neg = original.negate();
    expect(sum).not.toBe(original);
    expect(diff).not.toBe(original);
    expect(neg).not.toBe(original);
    expect(original.toJSON().amount).toBe('100.00');
  });
});

describe('Money: comparações', () => {
  test('zero, positivo e negativo', () => {
    expect(Money.zero('BRL').isZero()).toBe(true);
    expect(Money.zero('BRL').isPositive()).toBe(false);
    expect(Money.zero('BRL').isNegative()).toBe(false);
    expect(brl('0.01').isPositive()).toBe(true);
    expect(brl('0.01').negate().isNegative()).toBe(true);
  });

  test('isLessThan', () => {
    expect(brl('20.00').isLessThan(brl('80.00'))).toBe(true);
    expect(brl('80.00').isLessThan(brl('80.00'))).toBe(false);
    expect(brl('80.01').isLessThan(brl('80.00'))).toBe(false);
  });

  test('equals compara valor e moeda', () => {
    expect(brl('25.00').equals(brl('25.00'))).toBe(true);
    expect(brl('25.00').equals(brl('25.01'))).toBe(false);
    expect(brl('25.00').equals(usd('25.00'))).toBe(false);
  });

  test('zero exige moeda válida', () => {
    expect(() => Money.zero('xx')).toThrow(InvalidCurrencyError);
  });
});

describe('Money: conflito de moeda', () => {
  test.each([
    ['add', (a: Money, b: Money) => a.add(b)],
    ['subtract', (a: Money, b: Money) => a.subtract(b)],
    ['isLessThan', (a: Money, b: Money) => a.isLessThan(b)],
  ])('%s entre BRL e USD lança CurrencyMismatchError', (_, op) => {
    expect(() => op(brl('10.00'), usd('10.00'))).toThrow(CurrencyMismatchError);
  });

  test('o erro carrega as moedas e um código estável', () => {
    try {
      brl('10.00').add(usd('1.00'));
      throw new Error('deveria ter lançado');
    } catch (err) {
      expect(err).toBeInstanceOf(CurrencyMismatchError);
      const e = err as CurrencyMismatchError;
      expect(e.code).toBe('CURRENCY_MISMATCH');
      expect(e.expected).toBe('BRL');
      expect(e.received).toBe('USD');
    }
  });
});

describe('Money: serialização', () => {
  test('toJSON sempre com 2 casas e JSON.stringify estável', () => {
    expect(JSON.stringify({ money: brl('7.50') })).toBe('{"money":{"amount":"7.50","currency":"BRL"}}');
  });

  test('round-trip: from(toJSON()) devolve valor igual', () => {
    const m = brl('1234.56');
    expect(Money.from(m.toJSON()).equals(m)).toBe(true);
  });

  test('toString legível', () => {
    expect(brl('975.00').toString()).toBe('975.00 BRL');
  });
});

describe('Money.fromAggregate (totais do balancete)', () => {
  test('aceita sinal e mais dígitos que uma conta comporta, sem perder exatidão', () => {
    const big = Money.fromAggregate('-1999999999999999999.98', 'BRL');
    expect(big.isNegative()).toBe(true);
    expect(big.negate().toJSON().amount).toBe('1999999999999999999.98');
    expect(Money.fromAggregate('0.00', 'BRL').isZero()).toBe(true);
  });

  test.each(['1.0', '1e3', '', '01.00', '--1.00', '1.000'])('recusa "%s"', (bad) => {
    expect(() => Money.fromAggregate(bad, 'BRL')).toThrow(InvalidMoneyError);
  });
});
