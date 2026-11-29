import { describe, expect, test } from 'bun:test';
import { InvalidArgumentError } from '../../../../src/domain/shared/domain-error.ts';
import { requireNonEmpty, requireUuid } from '../../../../src/domain/shared/guards.ts';

describe('requireNonEmpty', () => {
  test('aceita identificadores comuns, inclusive Unicode bem formado', () => {
    for (const ok of ['provider-a', 'round:987/x', 'jogo-ção', 'emoji-🎰', 'a'.repeat(255)]) {
      expect(requireNonEmpty(ok, 'id')).toBe(ok);
    }
  });

  test.each([
    ['vazio', ''],
    ['só espaços', '   '],
    ['grande demais', 'a'.repeat(256)],
    ['NUL (o PostgreSQL recusa em text)', 'a\u0000b'],
    ['quebra de linha', 'a\nb'],
    ['ESC', 'a\u001bb'],
    ['DEL', 'a\u007fb'],
    ['surrogate solto (UTF-16 malformado)', 'a\ud800b'],
    ['surrogate baixo solto', '\udc00'],
  ])('recusa: %s', (_, value) => {
    expect(() => requireNonEmpty(value, 'id')).toThrow(InvalidArgumentError);
  });

  test('recusa o que não é string', () => {
    for (const v of [undefined, null, 42, {}, ['a']]) expect(() => requireNonEmpty(v, 'id')).toThrow(InvalidArgumentError);
  });
});

describe('requireUuid', () => {
  test('normaliza para minúsculas e recusa o resto', () => {
    expect(requireUuid('0192F291-27DD-7D3F-8071-5F8685DEEF37', 'id')).toBe('0192f291-27dd-7d3f-8071-5f8685deef37');
    for (const bad of ['abc', '0192f291-27dd-7d3f-8071-5f8685deef3', '0192f291-27dd-7d3f-8071-5f8685deef37\u0000']) {
      expect(() => requireUuid(bad, 'id')).toThrow(InvalidArgumentError);
    }
  });
});
