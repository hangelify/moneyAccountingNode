import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import type { EntityManager } from '@mikro-orm/core';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Market } from '../../entities/market.entity';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import { MarketService } from './market.service';

jest.setTimeout(30_000);

const { USER, AI } = MarketCategorySource;

// The category a market remembers (HAN-73), against the real schema.
describe('market category (PostgreSQL)', () => {
  let orm: MikroORM;
  const userId = randomUUID();
  let h = '';
  let other = '';
  let food = '';
  let shop = '';
  let cafe = '';
  let fun = '';
  let theirs = '';
  let linella = '';

  const sql = (
    query: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> =>
    orm.em.getConnection().execute(query, params);

  const insert = async (
    table: 'categories' | 'sub_categories' | 'markets',
    parent: string,
    name: string,
  ): Promise<string> => {
    const id = randomUUID();
    const column = table === 'sub_categories' ? 'category_id' : 'household_id';
    await sql(`insert into ${table} (id, name, ${column}) values (?, ?, ?)`, [
      id,
      name,
      parent,
    ]);
    return id;
  };

  const softDelete = (
    table: 'categories' | 'sub_categories' | 'markets',
    id: string,
  ): Promise<unknown> =>
    sql(`update ${table} set deleted_at = now() where id = ?`, [id]);

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Category', ?, 'x')`,
      [userId, `remembered-${userId}@example.com`],
    );
  });

  beforeEach(async () => {
    [h, other] = [randomUUID(), randomUUID()];
    for (const id of [h, other]) {
      await sql(
        `insert into households (id, name, created_by, currency) values (?, 'Category', ?, 'EUR')`,
        [id, userId],
      );
    }
    food = await insert('categories', h, 'Food');
    shop = await insert('sub_categories', food, 'Shop');
    cafe = await insert('sub_categories', food, 'Cafe');
    fun = await insert('categories', h, 'Fun');
    theirs = await insert('categories', other, 'Food');
    linella = await insert('markets', h, 'Linella');
  });

  afterEach(async () => {
    const hids = [h, other];
    await sql('delete from markets where household_id in (?, ?)', hids);
    await sql(
      `delete from sub_categories where category_id in
         (select id from categories where household_id in (?, ?))`,
      hids,
    );
    await sql('delete from households where id in (?, ?)', hids);
  });

  afterAll(async () => {
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  const service = (em: EntityManager = orm.em.fork()): MarketService =>
    new MarketService(em.getRepository(Market), em);

  interface Choice {
    category?: string;
    sub?: string | null;
    source?: MarketCategorySource;
    market?: string;
  }
  const rememberIn = (em: EntityManager, choice: Choice): Promise<boolean> =>
    service(em).rememberCategory(em, {
      householdId: h,
      marketId: choice.market ?? linella,
      category_id: choice.category ?? food,
      sub_category_id: choice.sub === undefined ? shop : choice.sub,
      source: choice.source ?? USER,
    });
  const remember = (choice: Choice = {}): Promise<boolean> =>
    orm.em.fork().transactional((em) => rememberIn(em, choice));

  /** What the columns hold, whether or not the rule acts. */
  const stored = async (
    market = linella,
  ): Promise<Record<string, unknown> | undefined> =>
    (
      await sql(
        `select category_id, sub_category_id, category_source as source
         from markets where id = ?`,
        [market],
      )
    )[0];
  const acting = async (name = 'Linella'): Promise<unknown> =>
    (await service().findByNames(h, [name])).get(name)?.category;

  const foodShop = (source = USER): Record<string, unknown> => ({
    category_id: food,
    sub_category_id: shop,
    source,
  });
  const none = { category_id: null, sub_category_id: null, source: null };

  it('answers one rule for all names of a market', async () => {
    const lidl = await insert('markets', h, 'Lidl');
    await remember();

    const found = await service().findByNames(h, [
      'LINELLA 222',
      'MAIB LINELLA NR35',
      'LIDL 1',
      'Unknown shop',
    ]);

    expect(found).toEqual(
      new Map([
        [
          'LINELLA 222',
          { market_id: linella, name: 'Linella', category: foodShop() },
        ],
        [
          'MAIB LINELLA NR35',
          { market_id: linella, name: 'Linella', category: foodShop() },
        ],
        ['LIDL 1', { market_id: lidl, name: 'Lidl', category: null }],
      ]),
    );
  });

  it('replaces a rule', async () => {
    await remember();
    await sql(
      `update markets set category_set_at = '2026-01-01T00:00:00Z' where id = ?`,
      [linella],
    );

    expect(await remember({ category: fun, sub: null })).toBe(true);

    expect(await acting()).toEqual({
      category_id: fun,
      sub_category_id: null,
      source: USER,
    });
    expect(
      await sql(
        `select 1 as fresh from markets
         where id = ? and category_set_at > now() - interval '1 minute'`,
        [linella],
      ),
    ).toHaveLength(1);
  });

  it.each([
    [USER, AI, false],
    [AI, AI, true],
    [AI, USER, true],
  ])('after %s, %s writes: %s', async (first, second, written) => {
    await remember({ source: first });

    expect(await remember({ category: fun, sub: null, source: second })).toBe(
      written,
    );

    expect(await stored()).toEqual(
      written
        ? { category_id: fun, sub_category_id: null, source: second }
        : foodShop(first),
    );
  });

  it('ignores a deleted category, and lets the AI replace it', async () => {
    await remember();
    await softDelete('categories', food);

    expect(await acting()).toBeNull();
    expect(await remember({ category: fun, sub: null, source: AI })).toBe(true);
    expect(await acting()).toEqual({
      category_id: fun,
      sub_category_id: null,
      source: AI,
    });
  });

  it('keeps the category when its sub-category is deleted', async () => {
    await remember();
    await softDelete('sub_categories', shop);

    expect(await acting()).toEqual({ ...foodShop(), sub_category_id: null });
    expect(await remember({ category: fun, sub: null, source: AI })).toBe(
      false,
    );
  });

  it('ignores a sub-category that is in another category now', async () => {
    await remember();
    await sql('update sub_categories set category_id = ? where id = ?', [
      fun,
      shop,
    ]);

    expect(await acting()).toEqual({ ...foodShop(), sub_category_id: null });
  });

  it('leaves a deleted sub-category out', async () => {
    await softDelete('sub_categories', shop);

    expect(await remember()).toBe(true);

    expect(await stored()).toEqual({ ...foodShop(), sub_category_id: null });
  });

  it('leaves out a sub-category of another category', async () => {
    expect(await remember({ category: fun, sub: cafe })).toBe(true);

    expect(await stored()).toEqual({
      category_id: fun,
      sub_category_id: null,
      source: USER,
    });
  });

  it('writes nothing outside the household', async () => {
    const theirMarket = await insert('markets', other, 'Linella');

    expect(await remember({ market: theirMarket })).toBe(false);
    expect(await remember({ category: theirs, sub: null })).toBe(false);

    expect(await stored(theirMarket)).toEqual(none);
    expect(await stored()).toEqual(none);
  });

  it.each(['markets', 'categories'] as const)(
    'writes nothing with a deleted row of %s',
    async (table) => {
      await softDelete(table, table === 'markets' ? linella : food);

      expect(await remember()).toBe(false);

      expect(await stored()).toEqual(none);
    },
  );

  it('forgets the rule with the market', async () => {
    await remember();
    await service().softDeleteMarket(linella, h);

    const again = await orm.em
      .fork()
      .transactional((em) =>
        service(em).findOrCreate(em, h, { name: 'Linella' }),
      );

    expect(again.id).not.toBe(linella);
    expect(await acting()).toBeNull();
  });

  it('keeps a choice the user makes meanwhile', async () => {
    const user = orm.em.fork();
    await user.begin();
    let ai: Promise<boolean>;
    try {
      expect(await rememberIn(user, { source: USER })).toBe(true);
      let settled = false;
      ai = remember({ category: fun, sub: null, source: AI }).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(settled).toBe(false);
      await user.commit();
    } finally {
      // Left open, it would block the clean-up after the test.
      if (user.isInTransaction()) await user.rollback();
    }

    expect(await ai).toBe(false);
    expect(await stored()).toEqual(foodShop());
  });

  describe('the list of markets (HAN-297)', () => {
    /** The category of each market in the list, by its name. */
    const listed = async (): Promise<Map<string, unknown>> =>
      new Map(
        (await service().listMarkets(h)).map(({ name, category }) => [
          name,
          category,
        ]),
      );

    it('gives the category each market remembers', async () => {
      const cinema = await insert('markets', h, 'Cinema');
      await insert('markets', h, 'Zara');
      await remember();
      await remember({ market: cinema, category: fun, sub: null, source: AI });

      expect(await listed()).toEqual(
        new Map([
          ['Linella', { ...foodShop(), confidence: null }],
          [
            'Cinema',
            {
              category_id: fun,
              sub_category_id: null,
              source: AI,
              confidence: null,
            },
          ],
          ['Zara', null],
        ]),
      );
    });

    it('leaves out a deleted category', async () => {
      await remember();
      await softDelete('categories', food);

      expect(await listed()).toEqual(new Map([['Linella', null]]));
    });

    it.each<[string, () => Promise<unknown>]>([
      ['deleted', () => softDelete('sub_categories', shop)],
      [
        'moved',
        () =>
          sql('update sub_categories set category_id = ? where id = ?', [
            fun,
            shop,
          ]),
      ],
    ])(
      'keeps the category when its sub-category is %s',
      async (_name, lose) => {
        await remember();
        await lose();

        expect((await listed()).get('Linella')).toEqual({
          ...foodShop(),
          sub_category_id: null,
          confidence: null,
        });
      },
    );

    it('asks as often for any number of markets', async () => {
      const queries = async (): Promise<number> => {
        const execute = jest.spyOn(orm.em.getConnection(), 'execute');
        try {
          await service().listMarkets(h);
          return execute.mock.calls.length;
        } finally {
          execute.mockRestore();
        }
      };
      const one = await queries();
      for (let i = 1; i < 20; i++) {
        await insert('markets', h, `Shop ${String(i)}`);
      }

      expect(one).toBeGreaterThan(0);
      expect(await queries()).toBe(one);
    });

    it('leaves other answers as they were', async () => {
      await remember();

      const answers = [
        await service().getMarket(linella, h),
        await service().updateMarket(linella, h, { city: 'Orhei' }),
      ];

      for (const answer of answers) {
        expect(answer).not.toHaveProperty('category');
      }
    });
  });
});
