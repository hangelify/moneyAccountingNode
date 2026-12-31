import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Market } from '../../entities/market.entity';
import { MarketNameSource } from '../../types/market-name-source.enum';
import { listNamedMarkets } from './market-names';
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
    await sql(
      `delete from sub_categories where category_id in
         (select id from categories where household_id = ?)`,
      [householdId],
    );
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

  describe('similar shops (HAN-297)', () => {
    /** The number of queries `action` makes. */
    const queriesOf = async (
      action: () => Promise<unknown>,
    ): Promise<number> => {
      const execute = jest.spyOn(orm.em.getConnection(), 'execute');
      try {
        await action();
        return execute.mock.calls.length;
      } finally {
        execute.mockRestore();
      }
    };

    const link = (
      ...links: [marketId: string, name: string][]
    ): Promise<void> =>
      orm.em.fork().transactional(async (em) => {
        const names = new MarketService(em.getRepository(Market), em);
        await names.lockNames(em, householdId);
        await names.linkNames(
          em,
          householdId,
          links.map(([marketId, name]) => ({ marketId, name })),
        );
      });

    /** The market each name leads to. */
    const leadsTo = async (...names: string[]): Promise<unknown[]> => {
      const found = await service().findByNames(householdId, names);
      return names.map((name) => found.get(name)?.market_id);
    };

    it('finds similar markets with their categories', async () => {
      const [category, sub] = [randomUUID(), randomUUID()];
      await sql(
        `insert into categories (id, name, household_id) values (?, 'Similar', ?)`,
        [category, householdId],
      );
      await sql(
        `insert into sub_categories (id, name, category_id) values (?, 'Similar', ?)`,
        [sub, category],
      );
      const linella = await insertMarket('Linella');
      await sql(
        `update markets set category_id = ?, sub_category_id = ?,
                category_source = 'user', category_set_at = now()
         where id = ?`,
        [category, sub, linella],
      );
      const shop = { market_id: linella, name: 'Linella', score: 0.8 };

      expect(await service().findSimilar(householdId, ['LINELA'])).toEqual(
        new Map([
          [
            'LINELA',
            [
              {
                ...shop,
                category: {
                  category_id: category,
                  sub_category_id: sub,
                  source: 'user',
                },
              },
            ],
          ],
        ]),
      );

      await sql('update categories set deleted_at = now() where id = ?', [
        category,
      ]);
      expect(await service().findSimilar(householdId, ['LINELA'])).toEqual(
        new Map([['LINELA', [{ ...shop, category: null }]]]),
      );
    });

    it('finds a market by a recorded name', async () => {
      const casa = await insertMarket('Casa');
      await insertName(casa, 'LINELLA 222', 'linella');
      const zara = await insertMarket('Zarra');

      const found = await service().findSimilar(householdId, [
        'LINELA',
        'ZARRRA',
      ]);

      expect(found.get('LINELA')).toMatchObject([
        { market_id: casa, name: 'Casa', score: 0.8 },
      ]);
      expect(found.get('ZARRRA')).toMatchObject([{ market_id: zara }]);
    });

    it('leaves out deleted markets and other households', async () => {
      await insertMarket('Linella', householdId, true);
      await insertMarket('Linella', otherHouseholdId);

      expect(await service().findSimilar(householdId, ['LINELA'])).toEqual(
        new Map(),
      );
    });

    // A ranking reads so many names and no more: always the same ones.
    it('reads the oldest markets and names first', async () => {
      const metro = await insertMarket('Metro');
      const casa = await insertMarket('Casa');
      await sql(
        `update markets set created_at = '2026-01-01T00:00:00Z' where id = ?`,
        [casa],
      );
      await insertName(casa, 'NEW', null);
      await insertName(casa, 'OLD', null);
      await sql(
        `update market_names set created_at = '2026-01-01T00:00:00Z' where name = 'OLD' and market_id = ?`,
        [casa],
      );

      expect(await listNamedMarkets(orm.em.fork(), householdId)).toMatchObject([
        { market_id: casa, names: ['OLD', 'NEW'] },
        { market_id: metro, names: [] },
      ]);
    });

    it('asks once for any number of names', async () => {
      const markets = service();
      const names = Array.from({ length: 20 }, (_, i) => `Shop ${String(i)}`);

      expect(
        await queriesOf(() => markets.findSimilar(householdId, names)),
      ).toBe(1);
      expect(await queriesOf(() => markets.findSimilar(householdId, []))).toBe(
        0,
      );
    });

    it('links names in one statement', async () => {
      const ids = [await insertMarket('Casa'), await insertMarket('Metro')];
      const names = Array.from(
        { length: 20 },
        (_, i) => `Shop${String.fromCharCode(97 + i)}`,
      );
      const markets = service();

      expect(
        await queriesOf(() =>
          markets.linkNames(
            orm.em.fork(),
            householdId,
            names.map((name, i) => ({ marketId: ids[i % 2] ?? '', name })),
          ),
        ),
      ).toBe(1);

      for (const [half, id] of ids.entries()) {
        expect(await namesOf(id)).toEqual(
          names
            .filter((_, i) => i % 2 === half)
            .map((name) => [name, name.toLowerCase(), 'bank']),
        );
      }
    });

    it('recognises a linked name and its branches', async () => {
      const linella = await insertMarket('Linella');

      await link([linella, 'MAGAZIN CENTRU VECHI 5']);

      expect(
        await leadsTo('MAGAZIN CENTRU VECHI 5', 'MAGAZIN CENTRU VECHI 7'),
      ).toEqual([linella, linella]);
    });

    it('links two spellings of one name', async () => {
      const casa = await insertMarket('Casa');

      await link([casa, 'Abcd'], [casa, 'ABCD']);

      expect(await namesOf(casa)).toEqual([['Abcd', 'abcd', 'bank']]);
    });

    it('never moves a name of a live market', async () => {
      const linella = await insertMarket('Linella');
      const casa = await insertMarket('Casa');
      await insertName(linella, 'ABCD 1', 'abcd');

      await link([casa, 'ABCD 1']);

      expect(await leadsTo('ABCD 1')).toEqual([linella]);
      expect(await namesOf(casa)).toEqual([]);
    });

    it('takes over a name of a deleted market', async () => {
      const deleted = await insertMarket('Linella', householdId, true);
      await insertName(deleted, 'ABCD 1', 'abcd');
      const casa = await insertMarket('Casa');

      await link([casa, 'ABCD 1']);

      expect(await leadsTo('ABCD 1')).toEqual([casa]);
      expect(await namesOf(deleted)).toEqual([]);
    });

    it('leaves a taken key out', async () => {
      const linella = await insertMarket('Linella');
      await insertName(linella, 'ABCD 1', 'abcd');
      const casa = await insertMarket('Casa');

      await link([casa, 'ABCD 2']);

      expect(await namesOf(casa)).toEqual([['ABCD 2', null, 'bank']]);
    });

    describe('moving names (HAN-288)', () => {
      const move = (...links: [string, string][]): Promise<void> =>
        service().moveNames(
          orm.em,
          householdId,
          links.map(([marketId, name]) => ({ marketId, name })),
        );

      it('moves a name with every name of its key', async () => {
        const linela = await insertMarket('Linela');
        const linella = await insertMarket('Linella');
        await insertName(linela, 'LINELA SRL', 'linela');
        await insertName(linela, 'LINELA 7', 'linela');
        await insertName(linela, 'ABCD 1', 'abcd');
        await sql(
          `insert into bills (household_id, market_id, amount, bill_date)
           values (?, ?, 1, '2026-06-05')`,
          [householdId, linela],
        );

        await move([linella, 'LINELA SRL']);

        expect(
          await leadsTo('LINELA SRL', 'LINELA 7', 'LINELA 5', 'ABCD 1'),
        ).toEqual([linella, linella, linella, linela]);
        expect(await namesOf(linela)).toEqual([['ABCD 1', 'abcd', 'manual']]);
        expect(
          await sql('select market_id from bills where household_id = ?', [
            householdId,
          ]),
        ).toEqual([{ market_id: linela }]);
      });

      it("leaves the market's own name with it", async () => {
        const linela = await insertMarket('Linela');
        const linella = await insertMarket('Linella');
        await insertName(linela, 'LINELA', 'linela');

        await move([linella, 'LINELA']);

        expect(await leadsTo('LINELA', 'LINELA 5')).toEqual([linela, linella]);
      });

      it('records a name nobody recorded', async () => {
        await insertMarket('Linela');
        const linella = await insertMarket('Linella');

        await move([linella, 'LINELA SRL']);

        expect(await namesOf(linella)).toEqual([
          ['LINELA SRL', 'linela', 'bank'],
        ]);
        expect(await leadsTo('LINELA 5')).toEqual([linella]);
      });

      it('gives a name without its key the key back', async () => {
        const linela = await insertMarket('Linela');
        const linella = await insertMarket('Linella');
        await insertName(linela, 'ABCD 1', null);

        await move([linella, 'ABCD 1']);

        expect(await leadsTo('ABCD 1', 'ABCD 2')).toEqual([linella, linella]);
      });

      it('keeps the names of other households', async () => {
        const theirs = await insertMarket('Linela', otherHouseholdId);
        await sql(
          `insert into market_names (household_id, market_id, name, key, source)
           values (?, ?, 'LINELA SRL', 'linela', 'bank')`,
          [otherHouseholdId, theirs],
        );
        await move([await insertMarket('Linella'), 'LINELA SRL']);
        expect(await namesOf(theirs)).toHaveLength(1);
      });

      it('asks as often for any number of names', async () => {
        const casa = await insertMarket('Casa');
        const names = Array.from({ length: 20 }, (_, i): [string, string] => [
          casa,
          `Shop${String.fromCharCode(97 + i)}`,
        ]);
        const forOne = await queriesOf(() => move([casa, 'ABCD']));
        expect(await queriesOf(() => move(...names))).toBe(forOne);
        expect(await queriesOf(() => move())).toBe(0);
      });
    });

    it('links nothing', async () => {
      const markets = service();
      expect(
        await queriesOf(() =>
          markets.linkNames(orm.em.fork(), householdId, []),
        ),
      ).toBe(0);
    });

    // Half of a surrogate pair: PostgreSQL takes it in no JSON.
    it('still records a name with half a character', async () => {
      const market = await service().createMarket(householdId, {
        name: 'Casa \ud83d',
      });

      expect(await namesOf(market.id)).toHaveLength(1);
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
