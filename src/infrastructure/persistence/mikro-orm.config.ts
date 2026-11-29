import { defineConfig, type Options } from '@mikro-orm/postgresql';
import { Migrator } from '@mikro-orm/migrations';
import { PERSISTENCE_SCHEMAS } from './schemas.ts';

export const MIGRATIONS_PATH = 'src/infrastructure/persistence/migrations';

/**
 * Identifica o pool no PostgreSQL (`application_name`, visível em
 * pg_stat_activity): separa as conexões da API das dos workers.
 *
 * Vai em `driverOptions`, que o MikroORM repassa ao Pool do `pg`: um
 * parâmetro na URL seria descartado (o MikroORM separa a URL em host, porta,
 * usuário e banco, e ignora a query string). Achado na stack: pela URL, o
 * nome chegava vazio.
 */
export function applicationName(name: string): Partial<Options> {
  return { driverOptions: { application_name: name } };
}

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
  return buildOrmConfig(url, applicationName('wagering-api'));
}

/**
 * Pool próprio dos workers (consumer, publisher da outbox, worker de
 * pendências). Achado do teste de carga: com um pool só, o publisher esperava
 * conexão atrás das requisições HTTP, e o outbox lag crescia sem limite em
 * saturação. Separados, a API saturada não trava a publicação (e vice-versa).
 */
export function workerOrmConfigFromEnv(): Options {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Missing required environment variable: DATABASE_URL');
  const size = Number.parseInt(process.env.WORKER_DB_POOL_SIZE ?? '4', 10);
  if (!Number.isInteger(size) || size < 1 || size > 50) throw new Error('WORKER_DB_POOL_SIZE must be an integer between 1 and 50');
  return buildOrmConfig(url, { ...applicationName('wagering-workers'), pool: { min: 1, max: size } });
}
