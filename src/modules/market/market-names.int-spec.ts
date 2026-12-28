import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Market } from '../../entities/market.entity';
import { MarketNameSource } from '../../types/market-name-source.enum';
import { MarketService } from './market.service';

jest.setTimeout(30_000);

// Market names against the real schema: findOrCreate matches the name
// exactly, ignoring case, and the unique index keeps a household to one live
// market per name. Also the market list with its bill counts, and the many
// names of one market (HAN-74).
describe('market names (PostgreSQL)', () => {
  let orm: MikroORM;
  let userId: string;
  let householdId: string;
  let otherHouseholdId: string;

  const sql = (query: string, params: unknown[] = []) =>
    orm.em.getConnection().execute(query, params);

  const clearMarkets = async (): Promise<void> => {
    const hids = [householdId, otherHouseholdId];
    await sql('delete from bills where household_id in (?, ?)', hids);
    await sql('delete from markets where household_id in (?, ?)', hids);
  };

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    userId = randomUUID();
    householdId = randomUUID();
    otherHouseholdId = randomUUID();
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Market', ?, 'x')`,
      [userId, `market-${userId}@example.com`],
    );
    for (const id of [householdId, otherHouseholdId]) {
      await sql(
        `insert into households (id, name, created_by, currency) values (?, 'Market', ?, 'EUR')`,
        [id, userId],
      );
    }
  });

  beforeEach(async () => {
    await clearMarkets();
  });

  afterAll(async () => {
    if (!orm) return;
    await clearMarkets();
    await sql('delete from households where id in (?, ?)', [
      householdId,
      otherHouseholdId,
    ]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  const insertMarket = async (
    name: string,
    hid = householdId,
    deleted = false,
  ): Promise<string> => {
    const id = randomUUID();
    await sql(
      `insert into markets (id, name, household_id, deleted_at) values (?, ?, ?, ${deleted ? 'now()' : 'null'})`,
      [id, name, hid],
    );
    return id;
  };

  const findOrCreate = (
    name: string,
    extra: Partial<Market> = {},
    source?: MarketNameSource,
    hid = householdId,
  ) => {
    const fork = orm.em.fork();
    const service = new MarketService(fork.getRepository(Market), fork);
    return fork.transactional((em) =>
      service.findOrCreate(em, hid, { name, ...extra }, source),
    );
  };

  /** [name, key, source] of a market's names, oldest first. */
  const namesOf = async (marketId: string): Promise<unknown[][]> =>
    (
      (await sql(
        `select name, key, source from market_names where market_id = ?
         order by created_at, name`,
        [marketId],
      )) as { name: string; key: string | null; source: string }[]
    ).map((row) => [row.name, row.key, row.source]);

  const insertName = (
    marketId: string,
    name: string,
    key: string | null,
  ): Promise<unknown> =>
    sql(
      `insert into market_names (household_id, market_id, name, key, source)
       values (?, ?, ?, ?, 'manual')`,
      [householdId, marketId, name, key],
    );

  const marketsNamed = async (name: string) =>
    (await sql(
      'select id from markets where household_id = ? and lower(name) = lower(?) and deleted_at is null',
      [householdId, name],
    )) as { id: string }[];

  it('finds the market of the same name, ignoring case', async () => {
    const id = await insertMarket('Lidl');

    const market = await findOrCreate('LIDL');

    expect(market.id).toBe(id);
  });

  it('treats LIKE wildcards in the name as plain characters', async () => {
    const lidl = await insertMarket('Lidl');

    const percent = await findOrCreate('%');
    const underscore = await findOrCreate('L_dl');

    expect(percent.id).not.toBe(lidl);
    expect(percent.name).toBe('%');
    expect(underscore.id).not.toBe(lidl);
  });

  it('creates a market with the given details when none matches', async () => {
    const market = await findOrCreate('Kaufland', {
      city: 'Chisinau',
      country: 'MD',
      address: 'Str. 1',
    });

    const fork = orm.em.fork();
    const saved = await fork.findOneOrFail(Market, market.id, {
      populate: ['household'],
    });
    expect(saved).toMatchObject({
      name: 'Kaufland',
      city: 'Chisinau',
      country: 'MD',
      address: 'Str. 1',
    });
    expect(saved.household.id).toBe(householdId);
  });

  it('ignores deleted markets and markets of other households', async () => {
    const deleted = await insertMarket('Linella', householdId, true);
    const foreign = await insertMarket('Linella', otherHouseholdId);

    const market = await findOrCreate('Linella');

    expect([deleted, foreign]).not.toContain(market.id);
  });

  /**
   * Calls findOrCreate for both names at once: the first one holds its
   * transaction open while the second, which cannot see its row, runs.
   */
  const together = async (
    first: string,
    second: string,
  ): Promise<[Market, Market]> => {
    let created!: () => void;
    let release!: () => void;
    const aCreated = new Promise<void>((r) => (created = r));
    const aReleased = new Promise<void>((r) => (release = r));
    const fork = orm.em.fork();
    const service = new MarketService(fork.getRepository(Market), fork);
    const a = fork.transactional(async (em) => {
      const market = await service.findOrCreate(em, householdId, {
        name: first,
      });
      created();
      await aReleased;
      return market;
    });
    await aCreated;
    const b = findOrCreate(second);
    await new Promise((r) => setTimeout(r, 200));
    release();
    return Promise.all([a, b]);
  };

  it('gives concurrent calls one market', async () => {
    const [ma, mb] = await together('Metro', 'METRO');

    expect(mb.id).toBe(ma.id);
    expect(await marketsNamed('metro')).toHaveLength(1);
  });

  it('gives concurrent branches one market', async () => {
    const [ma, mb] = await together('Linella 222', 'Linella 35');

    expect(mb.id).toBe(ma.id);
    expect(await namesOf(ma.id)).toHaveLength(2);
  });

  const service = () => {
    const fork = orm.em.fork();
    return new MarketService(fork.getRepository(Market), fork);
  };

  it('rejects creating a market under a live name with 409', async () => {
    await insertMarket('Lidl');

    await expect(
      service().createMarket(householdId, { name: 'lidl' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('creates a market under the name of a deleted one', async () => {
    await insertMarket('Lidl', householdId, true);

    const market = await service().createMarket(householdId, { name: 'Lidl' });

    expect(market.name).toBe('Lidl');
  });

  it('rejects renaming a market to a live name with 409', async () => {
    await insertMarket('Lidl');
    const id = await insertMarket('Metro');

    await expect(
      service().updateMarket(id, householdId, { name: 'LIDL' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('renames a market to another case of its own name', async () => {
    const id = await insertMarket('lidl');

    const market = await service().updateMarket(id, householdId, {
      name: 'Lidl',
    });

    expect(market.name).toBe('Lidl');
  });

  describe('many names of one market (HAN-74)', () => {
    it("finds the receipt's market for a bank name", async () => {
      const lidl = await findOrCreate('Lidl', {}, MarketNameSource.RECEIPT);

      const bank = await findOrCreate(
        'LIDL 1234 CHISINAU',
        {},
        MarketNameSource.BANK,
      );

      expect(bank.id).toBe(lidl.id);
      expect(await namesOf(lidl.id)).toEqual([
        ['Lidl', 'lidl', 'receipt'],
        ['LIDL 1234 CHISINAU', 'lidl', 'bank'],
      ]);
    });

    it('makes one group of two branches', async () => {
      const first = await findOrCreate('Linella 222');
      const second = await findOrCreate('Linella 35');

      expect(second.id).toBe(first.id);
      expect(first.name).toBe('Linella');
      expect(await namesOf(first.id)).toEqual([
        ['Linella 222', 'linella', 'manual'],
        ['Linella 35', 'linella', 'manual'],
      ]);
    });

    it('finds a market by a name with another key', async () => {
      const linella = await findOrCreate('Linella');
      await insertName(linella.id, 'MOLDRETAIL GROUP', 'moldretail');

      const market = await findOrCreate('MOLDRETAIL L-01/7');

      expect(market.id).toBe(linella.id);
    });

    it("prefers the market's own name", async () => {
      await findOrCreate('Linella');
      const branch = await service().createMarket(householdId, {
        name: 'Linella 222',
      });

      const market = await findOrCreate('linella 222');

      expect(market.id).toBe(branch.id);
    });

    it('finds a market that has no names yet', async () => {
      const id = await insertMarket('Linella');

      const market = await findOrCreate('Linella 222');

      expect(market.id).toBe(id);
      expect(await namesOf(id)).toEqual([['Linella 222', 'linella', 'manual']]);
    });

    it('records a name once', async () => {
      const market = await findOrCreate('Linella 222');
      await findOrCreate('LINELLA 222', {}, MarketNameSource.BANK);

      expect(await namesOf(market.id)).toEqual([
        ['Linella 222', 'linella', 'manual'],
      ]);
    });

    it('takes over a name of a deleted market', async () => {
      // The previous version, still running during a deploy, deletes a
      // market without its names.
      const deleted = await insertMarket('Linella', householdId, true);
      await insertName(deleted, 'Linella 222', 'linella');

      const market = await findOrCreate('Linella 222');

      expect(market.id).not.toBe(deleted);
      expect(await namesOf(deleted)).toEqual([]);
      expect(await namesOf(market.id)).toEqual([
        ['Linella 222', 'linella', 'manual'],
      ]);
    });

    it('keeps households apart', async () => {
      const mine = await findOrCreate('Linella 222');
      const other = await findOrCreate(
        'Linella 222',
        {},
        undefined,
        otherHouseholdId,
      );

      expect(other.id).not.toBe(mine.id);
      expect(await namesOf(mine.id)).toHaveLength(1);
      expect(await namesOf(other.id)).toHaveLength(1);
    });

    it('cuts a long name', async () => {
      const market = await findOrCreate(`Zigzag${'g'.repeat(300)}`);

      const [row] = await namesOf(market.id);
      expect(row?.[0]).toHaveLength(255);
      expect(market.name).toHaveLength(255);
    });

    it('creates a market next to a taken key', async () => {
      const linella = await findOrCreate('Linella');

      const branch = await service().createMarket(householdId, {
        name: 'Linella 222',
      });

      expect(branch.name).toBe('Linella 222');
      expect(await namesOf(branch.id)).toEqual([
        ['Linella 222', null, 'manual'],
      ]);
      expect((await findOrCreate('Linella 35')).id).toBe(linella.id);
    });

    it.each([true, false])(
      'keeps the old name after a rename (named before: %s)',
      async (named) => {
        const id = named
          ? (await findOrCreate('Moldretail')).id
          : await insertMarket('Moldretail');

        await service().updateMarket(id, householdId, { name: 'Linella' });

        expect((await findOrCreate('MOLDRETAIL GROUP F104')).id).toBe(id);
        expect((await findOrCreate('Linella 222')).id).toBe(id);
      },
    );

    it('does not take a key by a rename', async () => {
      const linella = await findOrCreate('Linella');
      const metro = await findOrCreate('Metro');

      await service().updateMarket(metro.id, householdId, {
        name: 'Linella 222',
      });

      expect(await namesOf(metro.id)).toEqual([
        ['Metro', 'metro', 'manual'],
        ['Linella 222', null, 'manual'],
      ]);
      expect((await findOrCreate('Linella 35')).id).toBe(linella.id);
    });

    it('releases names on delete', async () => {
      const old = await findOrCreate('Linella 222');

      await service().softDeleteMarket(old.id, householdId);

      expect(await namesOf(old.id)).toEqual([]);
      expect((await findOrCreate('Linella 222')).id).not.toBe(old.id);
    });

    it('finds many names at once and writes nothing', async () => {
      const linella = await findOrCreate('Linella');
      const lidl = await insertMarket('Lidl');
      const rows = (): Promise<unknown> =>
        sql(
          `select (select count(*)::int from markets) as markets,
                  (select count(*)::int from market_names) as names`,
        );
      const before = await rows();

      const found = await service().findByNames(householdId, [
        'LINELLA 222',
        'LIDL 1234 CHISINAU',
        'Unknown shop',
        '  ',
      ]);

      expect(found).toEqual(
        new Map([
          [
            'LINELLA 222',
            { market_id: linella.id, name: 'Linella', category: null },
          ],
          [
            'LIDL 1234 CHISINAU',
            { market_id: lidl, name: 'Lidl', category: null },
          ],
        ]),
      );
      expect(await rows()).toEqual(before);
    });

    it('finds any number of names with one query', async () => {
      const market = service();
      const conn = orm.em.getConnection();
      const execute = jest.spyOn(conn, 'execute');
      try {
        await market.findByNames(
          householdId,
          Array.from({ length: 20 }, (_, i) => `Shop number ${String(i)}`),
        );
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        execute.mockRestore();
      }
    });
  });

  it('lists live markets with their confirmed bill counts, most used first', async () => {
    await insertMarket('Lidl');
    const aldi = await insertMarket('Aldi');
    const rewe = await insertMarket('Rewe');
    await insertMarket('Metro', householdId, true);
    await insertMarket('Spar', otherHouseholdId);
    const bill = (
      market: string,
      status = 'confirmed',
      deleted = false,
    ): Promise<unknown> =>
      sql(
        `insert into bills (amount, bill_date, household_id, market_id, status, deleted_at)
         values (1, '2026-03-05', ?, ?, ?, ${deleted ? 'now()' : 'null'})`,
        [householdId, market, status],
      );
    await bill(aldi);
    await bill(aldi);
    await bill(rewe);
    // Not counted: a draft and a deleted bill.
    await bill(rewe, 'draft');
    await bill(rewe, 'confirmed', true);

    const list = await service().listMarkets(householdId);

    expect(list.map((m) => [m.name, m.bill_count])).toEqual([
      ['Aldi', 2],
      ['Rewe', 1],
      ['Lidl', 0],
    ]);
  });

  it('lists no markets for a household without any', async () => {
    await expect(service().listMarkets(householdId)).resolves.toEqual([]);
  });
});
