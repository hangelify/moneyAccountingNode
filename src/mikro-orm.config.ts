import { defineConfig } from '@mikro-orm/postgresql';
import { Migrator } from '@mikro-orm/migrations';
import { SeedManager } from '@mikro-orm/seeder';
import { ReflectMetadataProvider } from '@mikro-orm/decorators/legacy';

// Single ORM config for the app (AppModule), the MikroORM CLI and scripts/.
// Env is read on each call so AppModule resolves it at bootstrap, not import.
// Compiled entities live under dist/ as laid out by tsconfig.build.json
// (rootDir ./src), e.g. dist/entities/user.entity.js.
export function createMikroOrmConfig() {
  return defineConfig({
    host: process.env['DB_HOST'] || 'localhost',
    port: parseInt(process.env['DB_PORT'] || '5432', 10),
    user: process.env['DB_USER'] || 'postgres',
    password: process.env['DB_PASSWORD'] || 'postgres',
    dbName: process.env['DB_NAME'] || 'accounting',
    // v7 changed both defaults; keep the v6 behaviour the entities and the
    // existing data were written against (reflected property types, dates
    // read and written in the server's local timezone).
    metadataProvider: ReflectMetadataProvider,
    forceUtcTimezone: false,
    // v6 inferred `on update cascade` for every ManyToOne and the migrations
    // created the FKs that way; v7 no longer infers it.
    schemaGenerator: {
      defaultUpdateRule: 'cascade',
      // Triggers and functions are written by hand in migrations (the budget
      // revision, HAN-269); schema diffs must not drop them.
      ignoreTriggers: true,
      ignoreRoutines: true,
    },
    entities: ['./dist/**/*.entity.js'],
    entitiesTs: ['./src/**/*.entity.ts'],
    migrations: {
      path: './dist/migrations',
      pathTs: './src/migrations',
      glob: '!(*.d).{js,ts}',
      // One committed snapshot whatever DB_NAME is (CI, e2e and drift
      // checks use other database names).
      snapshotName: '.snapshot-accounting',
      // Each migration in its own transaction (HAN-190). With one shared
      // transaction a non-transactional migration (create index
      // concurrently) runs on another pooled connection and waits for locks
      // an earlier pending migration holds until the shared commit: the run
      // hangs. Trade-off: a failed run leaves the earlier migrations applied.
      allOrNothing: false,
    },
    seeder: {
      path: './src/seeders',
      pathTs: './src/seeders',
      glob: '!(*.d).{js,ts}',
      defaultSeeder: 'DatabaseSeeder',
    },
    extensions: [Migrator, SeedManager],
  });
}

// Default export is what the MikroORM CLI and scripts/ load.
export default createMikroOrmConfig();
