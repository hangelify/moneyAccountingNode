import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../src/mikro-orm.config';
import { Migration20261228120000_AddMarketNames } from '../src/migrations/Migration20261228120000_AddMarketNames';

type Row = Record<string, unknown>;

// The names of markets (HAN-74). Each test runs in a transaction that is
// rolled back, migrations included.
describe('market names schema (PostgreSQL)', () => {
  let orm: MikroORM;
  let trx: Awaited<
    ReturnType<ReturnType<MikroORM['em']['getConnection']>['begin']>
  >;
  let householdId = '';
  let otherId = '';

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
    householdId = randomUUID();
    otherId = randomUUID();
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'MN', ?, 'x')`,
      [userId, `market-names-${userId}@example.com`],
    );
    for (const id of [householdId, otherId]) {
      await sql(
        `insert into households (id, name, created_by, currency) values (?, 'MN', ?, 'MDL')`,
        [id, userId],
      );
    }
  });

  afterEach(async () => {
    await conn().rollback(trx);
  });

  const addMarket = async (
    name: string,
    hid = householdId,
  ): Promise<string> => {
    const id = randomUUID();
    await sql(`insert into markets (id, name, household_id) values (?, ?, ?)`, [
      id,
      name,
      hid,
    ]);
    return id;
  };

  const addName = (
    marketId: string,
    name: string,
    hid = householdId,
  ): Promise<Row[]> =>
    sql(
      `insert into market_names (household_id, market_id, name, key, source)
       values (?, ?, ?, 'linella', 'manual')`,
      [hid, marketId, name],
    );

  const names = async (): Promise<unknown[]> =>
    (
      await sql(
        `select name from market_names where household_id = ? order by name`,
        [householdId],
      )
    ).map((row) => row['name']);

  it('keeps one row per name in a household, ignoring case', async () => {
    const market = await addMarket('Linella');
    await addName(market, 'Linella 222');
    await addName(await addMarket('Linella', otherId), 'LINELLA 222', otherId);

    await expect(addName(market, 'LINELLA 222')).rejects.toMatchObject({
      code: '23505',
      message: expect.stringContaining(
        'market_names_household_id_lower_name_unique',
      ) as string,
    });
  });

  it('lets one market have many names of one key', async () => {
    const market = await addMarket('Linella');

    await addName(market, 'Linella 222');
    await addName(market, 'Linella 35');

    expect(await names()).toEqual(['Linella 222', 'Linella 35']);
  });

  it.each(['markets', 'households'])(
    'goes with its row in %s',
    async (table) => {
      const market = await addMarket('Linella');
      await addName(market, 'Linella 222');

      await sql(`delete from ${table} where id = ?`, [
        table === 'markets' ? market : householdId,
      ]);

      expect(await names()).toEqual([]);
    },
  );

  it('migrates down and up again', async () => {
    const present = (): Promise<Row[]> =>
      sql(
        `select typname from pg_type
         where typname in ('market_names', 'market_name_source')`,
      );
    const run = async (direction: 'up' | 'down'): Promise<void> => {
      const migration = new Migration20261228120000_AddMarketNames(
        orm.em.getDriver(),
        orm.config,
      );
      migration[direction]();
      for (const query of migration.getQueries().map(String)) await sql(query);
    };

    expect(await present()).toHaveLength(2);
    await run('down');
    expect(await present()).toEqual([]);

    await run('up');
    await addName(await addMarket('Linella'), 'Linella 222');
    expect(await names()).toEqual(['Linella 222']);
  });
});
