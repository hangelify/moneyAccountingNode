import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../src/mikro-orm.config';
import { Migration20261228130000_AddMarketCategory } from '../src/migrations/Migration20261228130000_AddMarketCategory';
import { Migration20261228130001_ValidateMarketCategory } from '../src/migrations/Migration20261228130001_ValidateMarketCategory';

type Row = Record<string, unknown>;

// The category a market remembers (HAN-73). Each test runs in a transaction
// that is rolled back, migrations included.
describe('market category schema (PostgreSQL)', () => {
  let orm: MikroORM;
  let trx: Awaited<
    ReturnType<ReturnType<MikroORM['em']['getConnection']>['begin']>
  >;
  let householdId = '';
  let food = '';
  let shop = '';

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
    const userId = randomUUID();
    [householdId, food, shop] = [randomUUID(), randomUUID(), randomUUID()];
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'MC', ?, 'x')`,
      [userId, `market-category-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'MC', ?, 'MDL')`,
      [householdId, userId],
    );
    await sql(
      `insert into categories (id, name, household_id) values (?, 'Food', ?)`,
      [food, householdId],
    );
    await sql(
      `insert into sub_categories (id, name, category_id) values (?, 'Shop', ?)`,
      [shop, food],
    );
  });

  afterEach(async () => {
    await conn().rollback(trx);
  });

  const addMarket = (rule: {
    category?: string;
    sub?: string;
    source?: string;
    setAt?: Date;
  }): Promise<Row[]> =>
    sql(
      `insert into markets (name, household_id, category_id, sub_category_id,
                            category_source, category_set_at)
       values (?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(),
        householdId,
        rule.category ?? null,
        rule.sub ?? null,
        rule.source ?? null,
        rule.setAt ?? null,
      ],
    );

  const marketCount = async (): Promise<unknown> =>
    (
      await sql(
        `select count(*)::int as n from markets where household_id = ?`,
        [householdId],
      )
    )[0]?.['n'];

  it('takes a market without a category', async () => {
    await addMarket({});

    expect(await marketCount()).toBe(1);
  });

  it('takes a category with and without a sub-category', async () => {
    const set = { source: 'user', setAt: new Date() };
    await addMarket({ category: food, ...set });
    await addMarket({ category: food, sub: shop, ...set });

    expect(await marketCount()).toBe(2);
  });

  it.each([
    ['a category without its source', () => ({ category: food })],
    ['a source alone', () => ({ source: 'user', setAt: new Date() })],
    ['a sub-category without a category', () => ({ sub: shop })],
  ])('refuses %s', async (_name, rule) => {
    await expect(addMarket(rule())).rejects.toMatchObject({
      code: '23514',
      message: expect.stringContaining('markets_category_check') as string,
    });
  });

  it('deletes a household with rules', async () => {
    await addMarket({
      category: food,
      sub: shop,
      source: 'user',
      setAt: new Date(),
    });

    // sub_categories does not cascade from categories (restrict).
    await sql(
      'update markets set sub_category_id = null where household_id = ?',
      [householdId],
    );
    await sql('delete from sub_categories where id = ?', [shop]);
    await sql('delete from households where id = ?', [householdId]);

    expect(await marketCount()).toBe(0);
  });

  it('migrates down and up again', async () => {
    const present = (): Promise<Row[]> =>
      sql(
        `select column_name from information_schema.columns
         where table_schema = current_schema() and table_name = 'markets'
           and column_name in ('category_id', 'sub_category_id',
                               'category_source', 'category_set_at')`,
      );
    const run = async (
      Target:
        | typeof Migration20261228130000_AddMarketCategory
        | typeof Migration20261228130001_ValidateMarketCategory,
      direction: 'up' | 'down',
    ): Promise<void> => {
      const migration = new Target(orm.em.getDriver(), orm.config);
      migration[direction]();
      for (const query of migration.getQueries().map(String)) await sql(query);
    };

    // The rows of beforeEach left deferred revision triggers (HAN-269), and
    // Postgres alters no table that has them pending.
    await sql('set constraints all immediate');
    expect(await present()).toHaveLength(4);
    await run(Migration20261228130001_ValidateMarketCategory, 'down');
    await run(Migration20261228130000_AddMarketCategory, 'down');
    expect(await present()).toEqual([]);

    await run(Migration20261228130000_AddMarketCategory, 'up');
    await run(Migration20261228130001_ValidateMarketCategory, 'up');
    expect(await present()).toHaveLength(4);
  });
});
