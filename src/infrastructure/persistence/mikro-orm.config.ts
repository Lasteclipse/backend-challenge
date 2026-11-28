import { defineConfig, type Options } from '@mikro-orm/postgresql';
import { Migrator } from '@mikro-orm/migrations';
import { PERSISTENCE_SCHEMAS } from './schemas.ts';

export const MIGRATIONS_PATH = 'src/infrastructure/persistence/migrations';

/** Configuração do MikroORM para uma URL de banco (a app usa DATABASE_URL; os testes, um banco próprio). */
export function buildOrmConfig(clientUrl: string, overrides: Partial<Options> = {}): Options {
  return defineConfig({
    clientUrl,
    entities: PERSISTENCE_SCHEMAS,
    extensions: [Migrator],
    migrations: {
      path: MIGRATIONS_PATH,
      tableName: 'mikro_orm_migrations',
      transactional: true,
      allOrNothing: true,
      snapshot: false,
    },
    pool: { min: 1, max: 10 },
    debug: false,
    ...overrides,
  });
}

export function ormConfigFromEnv(): Options {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Missing required environment variable: DATABASE_URL');
  return buildOrmConfig(url);
}
