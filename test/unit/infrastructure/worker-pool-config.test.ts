import { afterEach, describe, expect, test } from 'bun:test';
import {
  ormConfigFromEnv,
  workerOrmConfigFromEnv,
} from '../../../src/infrastructure/persistence/mikro-orm.config.ts';

const saved = { url: process.env.DATABASE_URL, size: process.env.WORKER_DB_POOL_SIZE };
afterEach(() => {
  process.env.DATABASE_URL = saved.url;
  if (saved.size === undefined) delete process.env.WORKER_DB_POOL_SIZE;
  else process.env.WORKER_DB_POOL_SIZE = saved.size;
});

describe('pools de conexão separados (API × workers)', () => {
  test('cada pool se identifica no PostgreSQL pelo application_name', () => {
    process.env.DATABASE_URL = 'postgres://u:p@db:5432/wager';
    // driverOptions vai direto para o Pool do pg (a query string da URL seria descartada).
    expect(ormConfigFromEnv().driverOptions).toEqual({ application_name: 'wagering-api' });
    expect(workerOrmConfigFromEnv().driverOptions).toEqual({ application_name: 'wagering-workers' });
  });

  test('workers têm pool próprio e pequeno (padrão 4), configurável', () => {
    process.env.DATABASE_URL = 'postgres://u:p@db:5432/wager';
    delete process.env.WORKER_DB_POOL_SIZE;
    expect(workerOrmConfigFromEnv().pool).toMatchObject({ max: 4 });
    process.env.WORKER_DB_POOL_SIZE = '8';
    expect(workerOrmConfigFromEnv().pool).toMatchObject({ max: 8 });
    expect(ormConfigFromEnv().pool).toMatchObject({ max: 10 }); // o da API não muda
  });

  test.each(['0', '-1', '51', 'abc'])('WORKER_DB_POOL_SIZE inválido (%s) impede a subida', (bad) => {
    process.env.DATABASE_URL = 'postgres://u:p@db:5432/wager';
    process.env.WORKER_DB_POOL_SIZE = bad;
    expect(() => workerOrmConfigFromEnv()).toThrow(/WORKER_DB_POOL_SIZE/);
  });

});
