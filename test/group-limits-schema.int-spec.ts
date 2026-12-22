import { randomUUID } from 'node:crypto';
import type { Migration } from '@mikro-orm/migrations';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../src/mikro-orm.config';
import { Migration20261211120000_AddGroupLimitTarget } from '../src/migrations/Migration20261211120000_AddGroupLimitTarget';
import { Migration20261211120001_AddGroupCarryStopTarget } from '../src/migrations/Migration20261211120001_AddGroupCarryStopTarget';
import { Migration20261211120002_ValidateGroupLimitTarget } from '../src/migrations/Migration20261211120002_ValidateGroupLimitTarget';
import { Migration20261211120003_AddGroupLimitIndexes } from '../src/migrations/Migration20261211120003_AddGroupLimitIndexes';

/** What a limit or a mark points at; the database wants exactly one. */
interface Target {
  categoryId?: string;
  groupId?: string;
}

type Row = Record<string, unknown>;

const TABLES = ['category_limits', 'category_limit_carry_stops'] as const;

// Limits and "do not carry over" marks of a category or a group (HAN-193).
// Each test runs in a transaction that is rolled back, migrations included.
describe('group limits schema (PostgreSQL)', () => {
  let orm: MikroORM;
  let trx: Awaited<
    ReturnType<ReturnType<MikroORM['em']['getConnection']>['begin']>
  >;
  let householdId = '';
  let categoryId = '';
  let groupId = '';

  const conn = (): ReturnType<MikroORM['em']['getConnection']> =>
    orm.em.getConnection();
  const sql = (query: string, params: unknown[] = []): Promise<Row[]> =>
    conn().execute<Row[]>(query, params, 'all', trx);

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
  });

  afterAll(async () => {
    await orm.close();
  });

  beforeEach(async () => {
    trx = await conn().begin();
    // The budget revision triggers (HAN-269) are deferred to commit; this
    // transaction writes rows and then alters their tables, which Postgres
    // refuses while trigger events are pending.
    await conn().execute('set constraints all immediate', [], 'run', trx);
    const userId = randomUUID();
    householdId = randomUUID();
    categoryId = randomUUID();
    groupId = randomUUID();
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'GL', ?, 'x')`,
      [userId, `group-limits-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'GL', ?, 'EUR')`,
      [householdId, userId],
    );
    await sql(
      `insert into categories (id, name, household_id) values (?, 'Bread', ?)`,
      [categoryId, householdId],
    );
    await sql(
      `insert into category_groups (id, name, household_id) values (?, 'Groceries', ?)`,
      [groupId, householdId],
    );
  });

  afterEach(async () => {
    await conn().rollback(trx);
  });

  /** Runs `action` in a savepoint and returns the error it fails with. */
  const failure = async (
    action: () => Promise<unknown>,
  ): Promise<{ code?: string; message: string }> => {
    await sql('savepoint expect_failure');
    try {
      await action();
    } catch (err) {
      await sql('rollback to savepoint expect_failure');
      return err as { code?: string; message: string };
    }
    throw new Error('expected to fail');
  };

  const limit = async (
    target: Target,
    from = '2026-01-01',
    to: string | null = null,
  ): Promise<string> => {
    const id = randomUUID();
    await sql(
      `insert into category_limits
         (id, household_id, category_id, group_id, period_type, amount, currency, effective_from, effective_to)
       values (?, ?, ?, ?, 'MONTHLY', 100, 'EUR', ?, ?)`,
      [
        id,
        householdId,
        target.categoryId ?? null,
        target.groupId ?? null,
        from,
        to,
      ],
    );
    return id;
  };

  const mark = async (
    target: Target,
    periodType = 'MONTHLY',
    periodStart = '2026-01-01',
  ): Promise<string> => {
    const id = randomUUID();
    await sql(
      `insert into category_limit_carry_stops
         (id, household_id, category_id, group_id, period_type, period_start)
       values (?, ?, ?, ?, ?, ?)`,
      [
        id,
        householdId,
        target.categoryId ?? null,
        target.groupId ?? null,
        periodType,
        periodStart,
      ],
    );
    return id;
  };

  const queriesOf = (
    migration: new (
      driver: ReturnType<MikroORM['em']['getDriver']>,
      config: MikroORM['config'],
    ) => Migration,
    direction: 'up' | 'down',
  ): string[] => {
    const m = new migration(orm.em.getDriver(), orm.config);
    void m[direction]();
    return m.getQueries().map(String);
  };

  const run = async (queries: string[]): Promise<void> => {
    for (const query of queries) await sql(query);
  };

  it('rejects a limit without a target or with two', async () => {
    for (const target of [{}, { categoryId, groupId }]) {
      const err = await failure(() => limit(target));
      expect(err.code).toBe('23514');
      expect(err.message).toContain('category_limits_one_target');
    }
  });

  it('rejects a mark without a target or with two', async () => {
    for (const target of [{}, { categoryId, groupId }]) {
      const err = await failure(() => mark(target));
      expect(err.code).toBe('23514');
      expect(err.message).toContain('category_limit_carry_stops_one_target');
    }
  });

  it('accepts a limit and a mark of a group', async () => {
    await expect(limit({ groupId })).resolves.toBeDefined();
    await expect(mark({ groupId })).resolves.toBeDefined();
  });

  it('allows one open version per group', async () => {
    await limit({ groupId }, '2026-01-01', '2026-02-01');
    await limit({ groupId }, '2026-02-01');

    const err = await failure(() => limit({ groupId }, '2026-03-01'));
    expect(err.code).toBe('23505');
    expect(err.message).toContain('category_limits_group_open_unique');
  });

  it('allows one mark per group and period', async () => {
    await mark({ groupId }, 'MONTHLY', '2026-01-01');
    await mark({ groupId }, 'MONTHLY', '2026-02-01');
    await mark({ groupId }, 'QUARTERLY', '2026-01-01');

    const err = await failure(() => mark({ groupId }, 'MONTHLY', '2026-01-01'));
    expect(err.code).toBe('23505');
    expect(err.message).toContain('category_limit_carry_stops_group_unique');
  });

  it('deleting a group row deletes its limits and marks', async () => {
    const kept = await limit({ categoryId });
    await limit({ groupId });
    await mark({ groupId });

    await sql('delete from category_groups where id = ?', [groupId]);

    expect(
      await sql('select id from category_limits where household_id = ?', [
        householdId,
      ]),
    ).toEqual([{ id: kept }]);
    expect(
      await sql(
        'select id from category_limit_carry_stops where household_id = ?',
        [householdId],
      ),
    ).toEqual([]);
  });

  it('has validated constraints', async () => {
    const rows = await sql(
      `select conname, convalidated from pg_constraint
       where conname in ('category_limits_group_id_fkey', 'category_limits_one_target',
                         'category_limit_carry_stops_group_id_fkey', 'category_limit_carry_stops_one_target')`,
    );
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r['convalidated'] === true)).toBe(true);
  });

  // Saving a limit locks the marks, then the limits. A migration holding
  // ACCESS EXCLUSIVE on one table while it waits for the other could
  // deadlock with it, so each changes a single table.
  it.each([
    [
      'category_limits',
      'category_limit_carry_stops',
      Migration20261211120000_AddGroupLimitTarget,
    ],
    [
      'category_limit_carry_stops',
      'category_limits',
      Migration20261211120001_AddGroupCarryStopTarget,
    ],
  ])(
    'one migration changes %s and never touches %s',
    (own, other, migration) => {
      for (const direction of ['up', 'down'] as const) {
        const text = queriesOf(migration, direction).join('\n');
        expect(text).toContain(`alter table "${own}"`);
        expect(text).not.toMatch(new RegExp(`\\b${other}\\b`));
      }
    },
  );

  describe('rollback', () => {
    // The whole down() runs. For the index migration this also proves the
    // check comes first: `drop index concurrently` fails in a transaction
    // with another message.
    it.each([
      [
        'AddGroupLimitIndexes',
        'limit',
        Migration20261211120003_AddGroupLimitIndexes,
      ],
      [
        'AddGroupLimitIndexes',
        'mark',
        Migration20261211120003_AddGroupLimitIndexes,
      ],
      [
        'AddGroupCarryStopTarget',
        'mark',
        Migration20261211120001_AddGroupCarryStopTarget,
      ],
      [
        'AddGroupLimitTarget',
        'limit',
        Migration20261211120000_AddGroupLimitTarget,
      ],
    ])('of %s refuses a group %s', async (_name, kind, migration) => {
      await (kind === 'limit' ? limit({ groupId }) : mark({ groupId }));
      const err = await failure(() => run(queriesOf(migration, 'down')));
      expect(err.message).toContain('group rows found');
    });

    it('down and up again keep category rows', async () => {
      const ids = {
        category_limits: await limit({ categoryId }),
        category_limit_carry_stops: await mark({ categoryId }),
      };

      await run(
        queriesOf(Migration20261211120001_AddGroupCarryStopTarget, 'down'),
      );
      await run(queriesOf(Migration20261211120000_AddGroupLimitTarget, 'down'));
      for (const table of TABLES) {
        const columns = await sql(
          `select column_name, is_nullable from information_schema.columns
           where table_schema = current_schema() and table_name = ?
             and column_name in ('category_id', 'group_id')`,
          [table],
        );
        expect(columns).toEqual([
          { column_name: 'category_id', is_nullable: 'NO' },
        ]);
      }

      await run(queriesOf(Migration20261211120000_AddGroupLimitTarget, 'up'));
      await run(
        queriesOf(Migration20261211120001_AddGroupCarryStopTarget, 'up'),
      );
      await run(
        queriesOf(Migration20261211120002_ValidateGroupLimitTarget, 'up'),
      );
      for (const table of TABLES) {
        expect(
          await sql(
            `select id, category_id, group_id from ${table} where household_id = ?`,
            [householdId],
          ),
        ).toEqual([
          { id: ids[table], category_id: categoryId, group_id: null },
        ]);
      }
    });
  });
});

// The index migration runs outside any transaction (HAN-193).
describe('group limits index migration (PostgreSQL)', () => {
  const INDEXES = [
    'category_limit_carry_stops_group_unique',
    'category_limits_group_open_unique',
    'category_limits_household_group_from_index',
  ];
  let orm: MikroORM;

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
  });

  afterAll(async () => {
    await orm.close();
  });

  // As for categories.group_id (HAN-190): `if not exists` alone would keep
  // the INVALID index a failed concurrent build leaves behind.
  it('replaces INVALID indexes left by a failed run', async () => {
    const conn = orm.em.getConnection();
    const names = `{${INDEXES.join(',')}}`;
    await conn.execute(
      `update pg_index set indisvalid = false
       where indexrelid in (select oid from pg_class where relname = any(?::text[]))`,
      [names],
    );
    const migration = new Migration20261211120003_AddGroupLimitIndexes(
      orm.em.getDriver(),
      orm.config,
    );
    migration.up();
    for (const query of migration.getQueries()) await conn.execute(query);
    await conn.execute('reset lock_timeout');
    await conn.execute('reset statement_timeout');

    const rows = await conn.execute<Row[]>(
      `select c.relname, i.indisvalid from pg_index i join pg_class c on c.oid = i.indexrelid
       where c.relname = any(?::text[]) order by c.relname`,
      [names],
    );
    expect(rows).toEqual(
      INDEXES.map((relname) => ({ relname, indisvalid: true })),
    );
  });
});
