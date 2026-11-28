import { MikroORM } from '@mikro-orm/postgresql';
import { ormConfigFromEnv } from '../src/infrastructure/persistence/mikro-orm.config.ts';

const direction = process.argv[2] ?? 'up';
if (direction !== 'up' && direction !== 'down') {
  console.error(`usage: bun run scripts/migrate.ts [up|down]`);
  process.exit(2);
}

const orm = await MikroORM.init(ormConfigFromEnv());
try {
  const applied = direction === 'up' ? await orm.migrator.up() : await orm.migrator.down();
  console.log(JSON.stringify({ level: 'info', msg: `migrations ${direction}`, count: applied.length, migrations: applied.map((m) => m.name) }));
} finally {
  await orm.close(true);
}
