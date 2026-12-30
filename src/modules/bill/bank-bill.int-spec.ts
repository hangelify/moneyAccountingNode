import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { defined } from '../../common/testing/defined';
import type { Bill } from '../../entities/bill.entity';
import { Market } from '../../entities/market.entity';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Currency } from '../../types/currency.enum';
import { ExchangeRateService } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import { MarketService } from '../market';
import { BankBillService, type BankExpense } from './bank-bill.service';

type Row = Record<string, unknown>;

jest.setTimeout(30_000);

// Bank operations become confirmed bills (HAN-81). The caller owns the
// transaction; here each test commits its own.
describe('BankBillService (PostgreSQL)', () => {
  let orm: MikroORM;
  let provider: StubProvider;
  const userId = randomUUID();
  let householdId = '';
  let food = '';
  let bread = '';
  let home = '';
  let pets = '';

  const sql = (query: string, params: unknown[] = []): Promise<Row[]> =>
    orm.em.getConnection().execute<Row[]>(query, params);

  const insert = async (table: string, row: Row): Promise<string> => {
    const values = { id: randomUUID(), ...row };
    const columns = Object.keys(values);
    await sql(
      `insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`,
      Object.values(values),
    );
    return values.id;
  };

  const service = (): BankBillService => {
    const em = orm.em.fork();
    return new BankBillService(
      new MarketService(em.getRepository(Market), em),
      new ExchangeRateService(em, provider),
    );
  };

  const expense = (over: Partial<BankExpense> = {}): BankExpense => ({
    index: 0,
    bill_date: '2026-06-05',
    amount: 55.69,
    currency: Currency.MDL,
    merchant: 'LINELLA 222',
    remember_category: true,
    ...over,
  });

  const save = (...expenses: BankExpense[]): Promise<Bill[]> => {
    const bills = service();
    return orm.em.fork().transactional(async (em) => {
      const checked = await bills.check(em, householdId, expenses);
      expect(checked.errors).toEqual([]);
      return bills.create(em, { householdId, userId }, expenses, checked);
    });
  };

  const billOf = async (bill: Bill | undefined): Promise<Row> =>
    defined(
      (
        await sql(
          `select b.source, b.status, b.bill_date::text, b.amount, b.currency,
                  b.created_by_user_id, b.market_name_raw, b.description, m.name as market
           from bills b left join markets m on m.id = b.market_id where b.id = ?`,
          [defined(bill).id],
        )
      )[0],
    );

  const linesOf = (bill: Bill | undefined): Promise<Row[]> =>
    sql(
      `select position, raw_name, amount, category_id, sub_category_id, group_id
       from bill_sub_categories where bill_id = ? order by position`,
      [defined(bill).id],
    );

  /** The markets of the household with the category each remembers. */
  const markets = (): Promise<Row[]> =>
    sql(
      `select name, category_id, sub_category_id, category_source
       from markets where household_id = ? order by name`,
      [householdId],
    );

  const linella = (
    category_id: string | null = null,
    sub_category_id: string | null = null,
  ): Promise<string> =>
    insert('markets', {
      household_id: householdId,
      name: 'Linella',
      category_id,
      sub_category_id,
      category_source: category_id && 'ai',
      category_set_at: category_id && '2026-06-01T00:00:00Z',
    });

  const foodRule = {
    name: 'Linella',
    category_id: '',
    sub_category_id: '',
    category_source: 'ai',
  };
  const userRule = (category_id: string): Row => ({
    name: 'Linella',
    category_id,
    sub_category_id: null,
    category_source: 'user',
  });

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Bank', ?, 'x')`,
      [userId, `bank-bill-${userId}@example.com`],
    );
  });

  beforeEach(async () => {
    provider = new StubProvider(`BANK-${randomUUID().slice(0, 8)}`);
    householdId = await insert('households', {
      name: 'Bank bills',
      created_by: userId,
      currency: 'MDL',
    });
    const household_id = householdId;
    food = await insert('categories', { household_id, name: 'Food' });
    home = await insert('categories', { household_id, name: 'Home' });
    bread = await insert('sub_categories', {
      category_id: food,
      name: 'Bread',
    });
    pets = await insert('category_groups', { household_id, name: 'Pets' });
    foodRule.category_id = food;
    foodRule.sub_category_id = bread;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const id = [householdId];
    await sql('delete from bills where household_id = ?', id);
    await sql('delete from markets where household_id = ?', id);
    await sql(
      `delete from sub_categories where category_id in
         (select id from categories where household_id = ?)`,
      id,
    );
    await sql('delete from households where id = ?', id);
  });

  afterAll(async () => {
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  it('writes a confirmed bank bill', async () => {
    const [bill] = await save(expense());

    expect(await billOf(bill)).toEqual({
      source: 'bank',
      status: 'confirmed',
      bill_date: '2026-06-05',
      amount: '55.69',
      currency: 'MDL',
      created_by_user_id: userId,
      market: 'Linella',
      market_name_raw: null,
      description: null,
    });
    expect(await linesOf(bill)).toEqual([
      {
        position: 0,
        raw_name: 'Linella',
        amount: '55.69',
        category_id: null,
        sub_category_id: null,
        group_id: null,
      },
    ]);
  });

  it('finds the shop by another branch', async () => {
    const bills = await save(
      expense(),
      expense({ index: 1, merchant: 'LINELLA 35' }),
    );

    expect(await markets()).toHaveLength(1);
    expect(
      (await Promise.all(bills.map(billOf))).map((b) => b['market']),
    ).toEqual(['Linella', 'Linella']);
    expect(
      await sql(
        `select name, source from market_names where household_id = ? order by name`,
        [householdId],
      ),
    ).toEqual([
      { name: 'LINELLA 222', source: 'bank' },
      { name: 'LINELLA 35', source: 'bank' },
    ]);
  });

  it('takes the category the shop remembers', async () => {
    await linella(food, bread);
    const [bill] = await save(expense());
    expect(await linesOf(bill)).toMatchObject([
      { raw_name: 'Linella', category_id: food, sub_category_id: bread },
    ]);
    expect(await markets()).toEqual([foodRule]);
  });

  it("prefers the user's category and remembers it", async () => {
    await linella(food, bread);
    const [bill] = await save(expense({ category_id: home }));
    expect(await linesOf(bill)).toMatchObject([
      { category_id: home, sub_category_id: null },
    ]);
    expect(await markets()).toEqual([userRule(home)]);
  });

  it('remembers the category of a sub-category', async () => {
    const [bill] = await save(expense({ sub_category_id: bread }));
    expect(await linesOf(bill)).toMatchObject([
      { category_id: food, sub_category_id: bread },
    ]);
    expect(await markets()).toEqual([{ ...foodRule, category_source: 'user' }]);
  });

  it('does not remember when told not to', async () => {
    await linella(food, bread);
    const [bill] = await save(
      expense({ category_id: home, remember_category: false }),
    );
    expect(await linesOf(bill)).toMatchObject([{ category_id: home }]);
    expect(await markets()).toEqual([foodRule]);
  });

  it("puts a group over the shop's category", async () => {
    await linella(food, bread);
    const [bill] = await save(expense({ group_id: pets }));
    expect(await linesOf(bill)).toMatchObject([
      {
        raw_name: 'Linella',
        category_id: food,
        sub_category_id: bread,
        group_id: pets,
      },
    ]);
    expect(await markets()).toEqual([foodRule]);
  });

  it('remembers the category, not the group', async () => {
    const [bill] = await save(expense({ category_id: home, group_id: pets }));
    expect(await linesOf(bill)).toMatchObject([
      { category_id: home, group_id: pets },
    ]);
    expect(await markets()).toEqual([userRule(home)]);
  });

  it('keeps other rows as the preview showed them', async () => {
    const [chosen, other] = await save(
      expense({ category_id: food }),
      expense({ index: null, merchant: 'LINELLA 35' }),
    );
    expect(await linesOf(chosen)).toMatchObject([{ category_id: food }]);
    expect(await linesOf(other)).toMatchObject([{ category_id: null }]);
    expect(await markets()).toEqual([userRule(food)]);
  });

  it.each([
    ['by date', '2026-06-07', '2026-06-05', true],
    ['by place on one day', '2026-06-05', '2026-06-05', false],
  ])(
    'remembers the latest operation %s',
    async (_name, firstDay, secondDay, firstWins) => {
      const [first, second] = firstWins ? [home, food] : [food, home];
      await save(
        expense({ bill_date: firstDay, category_id: first }),
        expense({
          index: 1,
          bill_date: secondDay,
          category_id: second,
          merchant: 'LINELLA 35',
        }),
      );
      expect(await markets()).toEqual([userRule(home)]);
    },
  );

  it('splits', async () => {
    const [bill] = await save(
      expense({
        amount: 100,
        split: [
          { group_id: pets, amount: 27 },
          { category_id: food, amount: 30 },
          { category_id: home, amount: 43 },
        ],
      }),
    );
    expect(await billOf(bill)).toMatchObject({
      amount: '100.00',
      market: 'Linella',
    });
    expect(await linesOf(bill)).toMatchObject([
      { position: 0, raw_name: 'Pets', amount: '27.00', group_id: pets },
      { position: 1, raw_name: 'Food', amount: '30.00', category_id: food },
      { position: 2, raw_name: 'Home', amount: '43.00', category_id: home },
    ]);
    expect(await markets()).toMatchObject([{ category_id: null }]);
  });

  it("does not put the shop's category on parts", async () => {
    await linella(food, bread);
    const [bill] = await save(
      expense({
        amount: 3,
        split: [
          { group_id: pets, amount: 1 },
          { category_id: home, amount: 2 },
        ],
      }),
    );
    expect(await linesOf(bill)).toMatchObject([
      { category_id: null, group_id: pets },
      { category_id: home, sub_category_id: null },
    ]);
  });

  it('names a transfer without a shop', async () => {
    const [bill] = await save(expense({ merchant: null, name: 'Аренда' }));
    expect(await billOf(bill)).toMatchObject({
      market: null,
      market_name_raw: null,
      description: 'Аренда',
    });
    expect(await linesOf(bill)).toMatchObject([{ raw_name: 'Аренда' }]);
    expect(await markets()).toEqual([]);
    expect(
      await sql('select id from market_names where household_id = ?', [
        householdId,
      ]),
    ).toEqual([]);
  });

  it('names the parts of a named transfer by it', async () => {
    const [bill] = await save(
      expense({
        merchant: null,
        name: 'Аренда',
        amount: 3,
        split: [
          { group_id: pets, amount: 1 },
          { category_id: home, amount: 2 },
        ],
      }),
    );
    expect((await linesOf(bill)).map((l) => l['raw_name'])).toEqual([
      'Аренда',
      'Аренда',
    ]);
  });

  it('names a transfer by its category', async () => {
    await linella();
    const [bill] = await save(expense({ merchant: null, category_id: home }));
    expect(await billOf(bill)).toMatchObject({
      market: null,
      description: null,
    });
    expect(await linesOf(bill)).toMatchObject([
      { raw_name: 'Home', category_id: home },
    ]);
    expect(await markets()).toMatchObject([{ category_id: null }]);
  });

  it('writes a purchase whose text is blank', async () => {
    const [bill] = await save(expense({ merchant: ' ' }));
    expect(await billOf(bill)).toMatchObject({ market: null });
    expect(await linesOf(bill)).toMatchObject([{ raw_name: '' }]);
  });

  it('ignores a remembered category deleted meanwhile', async () => {
    await linella(food, bread);
    await sql('update categories set deleted_at = now() where id = ?', [food]);
    const [bill] = await save(expense());
    expect(await linesOf(bill)).toMatchObject([
      { category_id: null, sub_category_id: null },
    ]);
  });

  describe('a suggestion of the AI (HAN-79)', () => {
    const foodLine = (): Row => ({
      raw_name: 'Linella',
      category_id: food,
      sub_category_id: bread,
      group_id: null,
    });
    const homeLine = (): Row => ({
      raw_name: 'Linella',
      category_id: home,
      sub_category_id: null,
      group_id: null,
    });
    const bareLine = {
      raw_name: 'Linella',
      category_id: null,
      sub_category_id: null,
      group_id: null,
    };
    const noRule = {
      name: 'Linella',
      category_id: null,
      sub_category_id: null,
      category_source: null,
    };

    const suggested = (over: Partial<BankExpense> = {}): BankExpense =>
      expense({
        suggested: { category_id: food, sub_category_id: bread },
        ...over,
      });

    /** The lines of the bills of `expenses`, in their order. */
    const linesAfter = async (...expenses: BankExpense[]): Promise<Row[]> =>
      (
        await Promise.all((await save(...expenses)).map((b) => linesOf(b)))
      ).flat();

    const setByUser = (): Promise<Row[]> =>
      sql(
        `update markets set category_source = 'user' where household_id = ?`,
        [householdId],
      );

    const ruleTimes = (): Promise<Row[]> =>
      sql('select category_set_at from markets where household_id = ?', [
        householdId,
      ]);

    const remove = (
      table: 'categories' | 'sub_categories',
      id: string,
    ): Promise<Row[]> =>
      sql(`update ${table} set deleted_at = now() where id = ?`, [id]);

    it('takes and remembers a suggestion', async () => {
      expect(await linesAfter(suggested({ index: null }))).toMatchObject([
        foodLine(),
      ]);
      expect(await markets()).toEqual([foodRule]);
    });

    it("prefers the shop's category", async () => {
      await linella(home);
      const before = await ruleTimes();
      expect(await linesAfter(suggested())).toMatchObject([homeLine()]);
      expect(await markets()).toEqual([
        { ...userRule(home), category_source: 'ai' },
      ]);
      expect(await ruleTimes()).toEqual(before);
    });

    it("prefers the user's choice", async () => {
      expect(await linesAfter(suggested({ category_id: home }))).toMatchObject([
        homeLine(),
      ]);
      expect(await markets()).toEqual([userRule(home)]);
    });

    it.each([false, true])(
      "keeps a user's choice made for another row, swapped: %s",
      async (swapped) => {
        const rows = [
          suggested({ category_id: home }),
          suggested({ index: 1, merchant: 'LINELLA 35' }),
        ];
        const lines = [homeLine(), foodLine()];
        expect(
          await linesAfter(...(swapped ? rows.toReversed() : rows)),
        ).toMatchObject(swapped ? lines.toReversed() : lines);
        expect(await markets()).toEqual([userRule(home)]);
      },
    );

    it('leaves no rule for a category not to remember', async () => {
      expect(
        await linesAfter(
          suggested({ category_id: home, remember_category: false }),
        ),
      ).toMatchObject([homeLine()]);
      expect(await markets()).toEqual([noRule]);
    });

    it('uses a suggestion without remembering it', async () => {
      expect(
        await linesAfter(suggested({ remember_category: false })),
      ).toMatchObject([foodLine()]);
      expect(await markets()).toEqual([noRule]);
    });

    it('puts a group over a suggestion', async () => {
      expect(await linesAfter(suggested({ group_id: pets }))).toMatchObject([
        { ...foodLine(), group_id: pets },
      ]);
      expect(await markets()).toEqual([foodRule]);
    });

    it('ignores a suggestion for a split', async () => {
      const lines = await linesAfter(
        suggested({
          amount: 3,
          split: [
            { group_id: pets, amount: 1 },
            { category_id: home, amount: 2 },
          ],
        }),
      );
      expect(lines).toMatchObject([
        { category_id: null, group_id: pets },
        { category_id: home, group_id: null },
      ]);
      expect(await markets()).toEqual([noRule]);
    });

    it('ignores a suggestion deleted meanwhile', async () => {
      await remove('categories', food);
      expect(await linesAfter(suggested())).toMatchObject([bareLine]);
      expect(await markets()).toEqual([noRule]);
    });

    it('keeps the category of a deleted sub-category', async () => {
      await remove('sub_categories', bread);
      expect(await linesAfter(suggested())).toMatchObject([
        { ...foodLine(), sub_category_id: null },
      ]);
      expect(await markets()).toEqual([{ ...foodRule, sub_category_id: null }]);
    });

    it('replaces a rule whose category is deleted', async () => {
      await linella(home);
      await setByUser();
      await remove('categories', home);
      expect(await linesAfter(suggested())).toMatchObject([foodLine()]);
      expect(await markets()).toEqual([foodRule]);
    });

    it('leaves an expense without a category', async () => {
      expect(await linesAfter(suggested({ no_category: true }))).toMatchObject([
        bareLine,
      ]);
      expect(await markets()).toEqual([noRule]);
    });

    it("leaves the shop's category as it was", async () => {
      await linella(home);
      await setByUser();
      const before = await ruleTimes();
      expect(await linesAfter(suggested({ no_category: true }))).toMatchObject([
        bareLine,
      ]);
      expect(await markets()).toEqual([userRule(home)]);
      expect(await ruleTimes()).toEqual(before);
    });

    it('takes a group without a category', async () => {
      expect(
        await linesAfter(suggested({ no_category: true, group_id: pets })),
      ).toMatchObject([{ ...bareLine, group_id: pets }]);
      expect(await markets()).toEqual([noRule]);
    });

    it.each([false, true])(
      'remembers no refused suggestion, swapped: %s',
      async (swapped) => {
        const rows = [
          suggested({ no_category: true }),
          suggested({ index: 1, merchant: 'LINELLA 35' }),
        ];
        const lines = [bareLine, foodLine()];
        expect(
          await linesAfter(...(swapped ? rows.toReversed() : rows)),
        ).toMatchObject(swapped ? lines.toReversed() : lines);
        expect(await markets()).toEqual([noRule]);
      },
    );

    it('remembers a choice next to a refusal', async () => {
      expect(
        await linesAfter(
          suggested({ no_category: true }),
          suggested({ index: 1, category_id: home }),
        ),
      ).toMatchObject([bareLine, homeLine()]);
      expect(await markets()).toEqual([userRule(home)]);
    });

    it('remembers the suggestion of the latest operation', async () => {
      await save(
        suggested({
          bill_date: '2026-06-07',
          suggested: { category_id: home },
        }),
        suggested({ index: 1 }),
      );
      expect(await markets()).toEqual([
        { ...userRule(home), category_source: 'ai' },
      ]);
    });
  });

  it('reports every bad expense', async () => {
    const gone = await insert('category_groups', {
      household_id: householdId,
      name: 'Gone',
      deleted_at: new Date(),
    });
    const { errors } = await orm.em.fork().transactional((em) =>
      service().check(em, householdId, [
        expense({ category_id: randomUUID() }),
        expense({ index: null }),
        expense({ index: 2, category_id: home, sub_category_id: bread }),
        expense({ index: 3, group_id: gone }),
        expense({
          index: 5,
          amount: 100,
          split: [
            { category_id: food, amount: 27 },
            { category_id: home, amount: 30 },
          ],
        }),
        expense({
          index: 6,
          amount: 2,
          split: [
            { category_id: food, amount: 1 },
            { group_id: gone, amount: 1 },
          ],
        }),
      ]),
    );
    expect(
      errors
        .map(({ index, field }) => [index, field] as const)
        .sort(([a], [b]) => a - b),
    ).toEqual([
      [0, 'category_id'],
      [2, 'sub_category_id'],
      [3, 'group_id'],
      [5, 'split'],
      [6, 'split.1.group_id'],
    ]);
  });

  it('saves rates of foreign days only', async () => {
    const bills = [
      { bill_date: '2026-06-05', currency: Currency.EUR },
      { bill_date: '2026-06-06', currency: Currency.MDL },
    ] as Bill[];
    await service().saveRates(Currency.MDL, bills);
    expect(provider.calls).toEqual(['2026-06-05']);
  });

  it('survives a rate provider that is down', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    provider.answer = () => Promise.reject(new Error('down'));
    const bills = [
      { bill_date: '2026-06-05', currency: Currency.EUR },
    ] as Bill[];
    await expect(
      service().saveRates(Currency.MDL, bills),
    ).resolves.toBeUndefined();
  });
});
