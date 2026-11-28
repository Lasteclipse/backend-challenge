import { MikroORM } from '@mikro-orm/postgresql';
import { buildOrmConfig } from '../../../src/infrastructure/persistence/mikro-orm.config.ts';

/**
 * Banco PostgreSQL real e descartável para testes de integração.
 * Cada arquivo de teste usa um banco próprio (`wager_test_<nome>`), recriado do
 * zero e migrado com as migrations de verdade. Nada de mock.
 */

// Lido uma vez, ao carregar: testes podem trocar DATABASE_URL depois (ex.: o teste HTTP).
const ADMIN_URL = process.env.DATABASE_URL;

function adminUrl(): string {
  const url = ADMIN_URL;
  if (!url) {
    throw new Error('DATABASE_URL não definida. Rode via: docker compose run --rm tools bun run test:integration');
  }
  return url;
}

function urlForDatabase(name: string): string {
  const url = new URL(adminUrl());
  url.pathname = `/${name}`;
  return url.toString();
}

async function withAdmin<T>(fn: (orm: MikroORM) => Promise<T>): Promise<T> {
  const orm = await MikroORM.init(buildOrmConfig(adminUrl(), { pool: { min: 0, max: 1 } }));
  try {
    return await fn(orm);
  } finally {
    await orm.close(true);
  }
}

export interface TestDatabase {
  orm: MikroORM;
  name: string;
  /** URL de conexão deste banco (para processos separados). */
  url: string;
  /** Fecha a conexão e apaga o banco. */
  destroy(): Promise<void>;
}

export async function createTestDatabase(
  suffix: string,
  options: { migrate?: boolean; poolMax?: number } = {},
): Promise<TestDatabase> {
  const name = `wager_test_${suffix}`.replace(/[^a-z0-9_]/g, '_');
  await withAdmin(async (admin) => {
    await admin.em.execute(`drop database if exists ${name} with (force)`);
    await admin.em.execute(`create database ${name}`);
  });

  const orm = await MikroORM.init(
    buildOrmConfig(urlForDatabase(name), { pool: { min: 1, max: options.poolMax ?? 20 } }),
  );
  if (options.migrate !== false) await orm.migrator.up();

  return {
    orm,
    name,
    url: urlForDatabase(name),
    async destroy() {
      await orm.close(true);
      await withAdmin((admin) => admin.em.execute(`drop database if exists ${name} with (force)`));
    },
  };
}
