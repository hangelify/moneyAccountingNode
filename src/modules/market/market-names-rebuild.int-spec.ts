import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Market } from '../../entities/market.entity';
import { MarketService } from './market.service';
import { lockMarketNames } from './market-names';
import {
  type HouseholdResult,
  rebuildMarketNames,
} from './market-names-rebuild';

jest.setTimeout(30_000);

type Row = Record<string, unknown>;

// `npm run markets:names` against the real schema (HAN-74), only ever for the
// households of this spec.
describe('rebuildMarketNames (PostgreSQL)', () => {
  let orm: MikroORM;
  const userId = randomUUID();
  let h = '';
  let other = '';

  const sql = (query: string, params: unknown[] = []): Promise<Row[]> =>
    orm.em.getConnection().execute<Row[]>(query, params);

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Names', ?, 'x')`,
      [userId, `names-rebuild-${userId}@example.com`],
    );
  });

  beforeEach(async () => {
    [h, other] = [randomUUID(), randomUUID()].sort() as [string, string];
    for (const id of [h, other]) {
      await sql(
        `insert into households (id, name, created_by, currency) values (?, 'Names', ?, 'EUR')`,
        [id, userId],
      );
    }
  });

  afterEach(async () => {
    for (const table of ['bills', 'markets', 'households']) {
      const column = table === 'households' ? 'id' : 'household_id';
      await sql(`delete from ${table} where ${column} in (?, ?)`, [h, other]);
    }
  });

  afterAll(async () => {
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  const addMarket = async (
    name: string,
    opts: { household?: string; deleted?: boolean } = {},
  ): Promise<string> => {
    const id = randomUUID();
    await sql(
      `insert into markets (id, name, household_id, deleted_at) values (?, ?, ?, ?)`,
      [id, name, opts.household ?? h, opts.deleted ? new Date() : null],
    );
    return id;
  };

  const addBill = async (
    marketId: string,
    opts: { raw?: string; status?: string; deleted?: boolean } = {},
  ): Promise<string> => {
    const id = randomUUID();
    await sql(
      `insert into bills (id, household_id, bill_date, amount, status, currency, source, market_id, market_name_raw, deleted_at)
       select ?, household_id, '2026-11-10', 10, ?, 'EUR', 'manual', id, ?, ?
       from markets where id = ?`,
      [
        id,
        opts.status ?? 'confirmed',
        opts.raw ?? null,
        opts.deleted ? new Date() : null,
        marketId,
      ],
    );
    return id;
  };

  const addName = (
    marketId: string,
    name: string,
    key: string | null,
  ): Promise<Row[]> =>
    sql(
      `insert into market_names (household_id, market_id, name, key, source)
       select household_id, id, ?, ?, 'manual' from markets where id = ?`,
      [name, key, marketId],
    );

  const bill = async (id: string): Promise<unknown[]> => {
    const [row] = await sql(
      'select market_id, market_name_raw from bills where id = ?',
      [id],
    );
    return [row?.['market_id'], row?.['market_name_raw']];
  };
  const liveMarkets = async (household = h): Promise<unknown[]> =>
    (
      await sql(
        `select name from markets where household_id = ? and deleted_at is null order by name`,
        [household],
      )
    ).map((row) => row['name']);
  /** [name, key, source] of a market. */
  const namesOf = async (marketId: string): Promise<unknown[]> =>
    (
      await sql(
        `select name, key, source from market_names where market_id = ? order by name`,
        [marketId],
      )
    ).map((row) => [row['name'], row['key'], row['source']]);

  const everything = async (): Promise<Row[][]> =>
    Promise.all(
      ['markets', 'market_names', 'bills'].map((table) =>
        sql(
          `select t.*, t.xmin::text from ${table} t where household_id in (?, ?) order by id`,
          [h, other],
        ),
      ),
    );

  const run = (
    opts: { apply?: boolean; skip?: string[] } = {},
  ): Promise<HouseholdResult[]> =>
    rebuildMarketNames(orm.em.fork(), {
      apply: opts.apply ?? true,
      skip: opts.skip ?? [],
      householdIds: [h, other],
    });

  it('changes nothing without apply', async () => {
    const linella = await addMarket('Linella');
    await addBill(await addMarket('Linella 222'));
    const before = await everything();

    const [result] = await run({ apply: false });

    expect(result).toMatchObject({
      household_id: h,
      household_name: 'Names',
      plan: {
        merges: [
          {
            keys: ['linella'],
            keeper: { id: linella, bills: 0 },
            losers: [{ name: 'Linella 222', bills: 1 }],
          },
        ],
      },
    });
    expect(await everything()).toEqual(before);
  });

  it('merges duplicates', async () => {
    const linella = await addMarket('Linella');
    const branch = await addMarket('Linella 222');
    const bills = [
      await addBill(branch),
      await addBill(branch, { status: 'draft' }),
      await addBill(branch, { deleted: true }),
    ];
    const printed = await addBill(branch, { raw: 'LINELLA SRL' });

    await run();

    for (const id of bills) {
      expect(await bill(id)).toEqual([linella, 'Linella 222']);
    }
    expect(await bill(printed)).toEqual([linella, 'LINELLA SRL']);
    expect(await liveMarkets()).toEqual(['Linella']);
    expect(await namesOf(linella)).toEqual([
      ['Linella', 'linella', 'backfill'],
      ['Linella 222', 'linella', 'backfill'],
    ]);
  });

  it('keeps the older of equal branches', async () => {
    const newer = await addMarket('Linella 222');
    const older = await addMarket('Linella 35');
    await sql(`update markets set created_at = ? where id = ?`, [
      '2026-01-02T03:04:05Z',
      older,
    ]);

    const [result] = await run();

    expect(result?.error).toBeUndefined();
    expect(result?.plan.merges).toMatchObject([
      { keeper: { id: older }, losers: [{ id: newer }] },
    ]);
  });

  it('merges duplicates used before the first run', async () => {
    await addMarket('Linella');
    await addMarket('Linella 222');
    for (const name of ['Linella 222', 'Linella']) {
      const fork = orm.em.fork();
      const service = new MarketService(fork.getRepository(Market), fork);
      await fork.transactional((em) => service.findOrCreate(em, h, { name }));
    }

    await run();

    expect(await liveMarkets()).toEqual(['Linella']);
  });

  it('keeps the branch of a renamed market', async () => {
    const market = await addMarket('Linella 222');
    const plain = await addBill(market);
    const printed = await addBill(market, { raw: 'LINELLA SRL' });

    await run();

    expect(await liveMarkets()).toEqual(['Linella']);
    expect(await bill(plain)).toEqual([market, 'Linella 222']);
    expect(await bill(printed)).toEqual([market, 'LINELLA SRL']);
  });

  it('does nothing the second time', async () => {
    await addBill(await addMarket('Linella 222'));
    await addBill(await addMarket('Linella 35'));
    await addMarket('OVICO');
    await run();
    const after = await everything();

    const [result] = await run();

    expect(result?.plan).toEqual({
      merges: [],
      renames: [],
      splits: [],
      names: [],
    });
    expect(await everything()).toEqual(after);
  });

  it('follows changed rules', async () => {
    const market = await addMarket('Linella');
    await addName(market, 'Linella', 'an old key');

    await run();

    expect(await namesOf(market)).toEqual([['Linella', 'linella', 'manual']]);
  });

  it('drops names of deleted markets', async () => {
    const deleted = await addMarket('Metro', { deleted: true });
    await addName(deleted, 'Linella', 'linella');
    const live = await addMarket('Linella');

    await run();

    expect(await namesOf(deleted)).toEqual([]);
    expect(await namesOf(live)).toEqual([['Linella', 'linella', 'backfill']]);
  });

  it('leaves a skipped key', async () => {
    await addMarket('Linella');
    await addMarket('Linella 222');

    await run({ skip: ['linella'] });

    expect(await liveMarkets()).toEqual(['Linella', 'Linella 222']);
  });

  it('takes a skipped key as typed', async () => {
    await addMarket('Linella');
    await addMarket('Linella 222');

    await run({ skip: [' Linella '] });

    expect(await liveMarkets()).toEqual(['Linella', 'Linella 222']);
  });

  it('refuses a skipped key that no market has', async () => {
    await addMarket('Linella');
    await addMarket('Linella 222');

    await expect(run({ skip: ['linela', 'linella'] })).rejects.toThrow(
      'No market has the key: linela',
    );

    expect(await liveMarkets()).toEqual(['Linella', 'Linella 222']);
  });

  it('keeps households apart', async () => {
    await addMarket('Linella');
    await addMarket('Linella 222', { household: other });
    await sql('update households set deleted_at = now() where id = ?', [other]);

    const results = await run();

    expect(results.map((r) => r.household_id)).toEqual([h]);
    expect(await liveMarkets()).toEqual(['Linella']);
    expect(await liveMarkets(other)).toEqual(['Linella 222']);

    await sql('update households set deleted_at = null where id = ?', [other]);
    await run();

    expect(await liveMarkets()).toEqual(['Linella']);
    expect(await liveMarkets(other)).toEqual(['Linella']);
  });

  it('retries a deadlock', async () => {
    const linella = await addMarket('Linella');
    const id = await addBill(await addMarket('Linella 222'));
    let rebuilt: Promise<HouseholdResult[]> | undefined;

    // As a bill being confirmed: its row first, then the names.
    await orm.em.fork().transactional(async (em) => {
      await em
        .getConnection()
        .execute(
          'select 1 from bills where id = ? for update',
          [id],
          'all',
          em.getTransactionContext(),
        );
      rebuilt = run();
      await someoneWaitsForALock();
      await lockMarketNames(em, h);
    });

    expect((await rebuilt)?.[0]?.error).toBeUndefined();
    expect(await bill(id)).toEqual([linella, 'Linella 222']);
  });

  it('gives a bill saved during a merge the market that stays', async () => {
    const linella = await addMarket('Linella');
    const branch = await addMarket('Linella 222');
    await addName(branch, 'Linella 222', 'linella');
    const slow = await addBill(branch);
    let rebuilt: Promise<HouseholdResult[]> | undefined;
    let saved: Promise<string> | undefined;

    // The merge has its markets locked and waits for this bill.
    await orm.em.fork().transactional(async (em) => {
      await em
        .getConnection()
        .execute(
          'select 1 from bills where id = ? for update',
          [slow],
          'all',
          em.getTransactionContext(),
        );
      rebuilt = run();
      await someoneWaitsForALock();
      const fork = orm.em.fork();
      const service = new MarketService(fork.getRepository(Market), fork);
      saved = fork.transactional(async (tx) => {
        const market = await service.findOrCreate(tx, h, {
          name: 'Linella 222',
        });
        return market.id;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    expect((await rebuilt)?.[0]?.error).toBeUndefined();
    expect(await saved).toBe(linella);
  });

  async function someoneWaitsForALock(): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const waiting = await sql(
        `select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if (waiting.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('nothing waited for a lock');
  }

  it('goes on after an error', async () => {
    for (const household of [h, other]) {
      await addMarket('Linella', { household });
      await addMarket('Linella 222', { household });
    }
    await sql(
      `create function names_rebuild_fail() returns trigger language plpgsql as
       $$ begin raise exception 'refused by the test'; end $$`,
    );
    try {
      await sql(
        `create trigger names_rebuild_fail before update on markets
         for each row when (old.household_id = '${h}')
         execute function names_rebuild_fail()`,
      );

      const [failed, done] = await run();

      expect(failed?.error).toContain('refused by the test');
      expect(done?.error).toBeUndefined();
      expect(await liveMarkets()).toEqual(['Linella', 'Linella 222']);
      expect(
        await sql('select 1 from market_names where household_id = ?', [h]),
      ).toEqual([]);
      expect(await liveMarkets(other)).toEqual(['Linella']);
    } finally {
      await sql('drop function names_rebuild_fail() cascade');
    }
  });
});
