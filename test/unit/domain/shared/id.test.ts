import { describe, expect, test } from 'bun:test';
import { UUID_V7_PATTERN, newId } from '../../../../src/domain/shared/id.ts';

describe('newId (UUIDv7)', () => {
  test('gera UUID versão 7 com variante RFC', () => {
    for (let i = 0; i < 100; i++) expect(newId()).toMatch(UUID_V7_PATTERN);
  });

  test('ids de instantes diferentes ordenam pelo tempo', () => {
    const earlier = newId(Date.parse('2026-01-01T00:00:00Z'));
    const later = newId(Date.parse('2026-01-01T00:00:01Z'));
    expect(earlier < later).toBe(true);
  });

  test('não repete em 10 mil chamadas no mesmo milissegundo', () => {
    const now = Date.now();
    const ids = new Set(Array.from({ length: 10_000 }, () => newId(now)));
    expect(ids.size).toBe(10_000);
  });
});
