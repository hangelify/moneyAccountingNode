import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/core';
import { NotFoundException } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Test } from '@nestjs/testing';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Bill } from '../../entities/bill.entity';
import { Market } from '../../entities/market.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { EXCHANGE_RATE_PROVIDER, ExchangeRateService } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import { MarketService } from '../market';
import { BillCrudService } from './bill-crud.service';
import { BillDuplicatesService } from './bill-duplicates.service';
import { BillConversionService } from './household-conversion';
import type { BillsByGroupQueryDto } from './dto/bills-by-group-query.dto';
import type { BillsByGroupResponseDto } from './dto/bills-by-group-response.dto';

jest.setTimeout(60_000);

const SOURCE = 'TEST-BBG';
// MDL per unit. Loaded up front.
const RATES: Record<string, Record<string, number>> = {
  '2026-10-01': { EUR: 20.0, USD: 18.0 },
};
// Saved by the provider but not loaded up front: the list loads it (HAN-161).
const COLD_RATES: Record<string, Record<string, number>> = {
  '2026-06-20': { EUR: 20.0, USD: 18.0 },
};
const PUBLISHED = { ...RATES, ...COLD_RATES };

const { MONTHLY, QUARTERLY } = LimitPeriodType;

/** `[category | null, amount, opts]`. */
type Line = [string | null, number, { sub?: string; group?: string }?];

// Bills of a group limit (HAN-198): bills of a limit period with a line that
// counts against the group's limit (the line rule of HAN-196), whole, with
// the group's contribution and its total — the report row of the group, or
// with a category, the row of the group's breakdown.
describe('bills of a group (PostgreSQL)', () => {
  let orm: MikroORM;
  let crud: BillCrudService;
  const userId = randomUUID();
  const hid = randomUUID();
  const otherHid = randomUUID();
  const g = { groceries: '', seasonal: '', gone: '', foreign: '' };
  const c = {
    bread: '',
    dairy: '',
    toys: '',
    fir: '',
    oldbread: '',
    foreign: '',
  };
  const b = { mixed: '', cents: '', manual: '', none: '', cold: '' };

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T> => orm.em.getConnection().execute(query, params) as Promise<T>;

  async function group(householdId: string, name: string): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into category_groups (id, household_id, name) values (?, ?, ?)`,
      [id, householdId, name],
    );
    return id;
  }

  async function category(
    householdId: string,
    name: string,
    groupId: string | null = null,
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into categories (id, name, household_id, group_id) values (?, ?, ?, ?)`,
      [id, name, householdId, groupId],
    );
    return id;
  }

  async function sub(categoryId: string, name: string): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into sub_categories (id, name, category_id) values (?, ?, ?)`,
      [id, name, categoryId],
    );
    return id;
  }

  async function limit(
    column: 'category_id' | 'group_id',
    id: string,
    type: LimitPeriodType,
  ): Promise<void> {
    await sql(
      `insert into category_limits (household_id, ${column}, period_type, amount, currency, effective_from)
       values (?, ?, ?, 400, 'EUR', '2026-06-01')`,
      [hid, id, type],
    );
  }

  async function bill(
    day: string,
    lines: Line[],
    currency = 'EUR',
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into bills (id, household_id, created_by_user_id, bill_date, amount, status, currency)
       values (?, ?, ?, ?, ?, 'confirmed', ?)`,
      [
        id,
        hid,
        userId,
        day,
        lines.reduce((s, [, amount]) => s + amount, 0),
        currency,
      ],
    );
    for (const [cat, amount, opts] of lines) {
      await sql(
        `insert into bill_sub_categories (id, bill_id, category_id, sub_category_id, group_id, raw_name, product_count, amount)
         values (?, ?, ?, ?, ?, 'item', 1, ?)`,
        [randomUUID(), id, cat, opts?.sub ?? null, opts?.group ?? null, amount],
      );
    }
    return id;
  }

  beforeAll(async () => {
    const provider = new StubProvider(SOURCE);
    provider.answer = (date) =>
      Promise.resolve(
        PUBLISHED[date]
          ? {
              date,
              rates: Object.entries(PUBLISHED[date]).map(
                ([currency, rate]) => ({ currency, rate, nominal: 1 }),
              ),
            }
          : null,
      );
    const mod = await Test.createTestingModule({
      imports: [
        MikroOrmModule.forRoot({
          ...createMikroOrmConfig(),
          allowGlobalContext: true,
        }),
        MikroOrmModule.forFeature([Bill, Market, SubCategory]),
        ExchangeRateModule,
      ],
      providers: [
        BillCrudService,
        MarketService,
        BillConversionService,
        BillDuplicatesService,
      ],
    })
      .overrideProvider(EXCHANGE_RATE_PROVIDER)
      .useValue(provider)
      .compile();
    orm = mod.get(MikroORM);
    crud = mod.get(BillCrudService);
    await mod
      .get(ExchangeRateService)
      .ensureDays(Object.keys(RATES), { max: 10 });

    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Bbg', ?, 'x')`,
      [userId, `bills-by-group-${userId}@example.com`],
    );
    for (const id of [hid, otherHid]) {
      await sql(
        `insert into households (id, name, created_by, currency) values (?, 'Bbg', ?, 'EUR')`,
        [id, userId],
      );
    }
    g.groceries = await group(hid, 'Groceries');
    g.seasonal = await group(hid, 'Seasonal');
    g.gone = await group(hid, 'Gone');
    g.foreign = await group(otherHid, 'Groceries');
    await sql('update category_groups set deleted_at = now() where id = ?', [
      g.gone,
    ]);
    c.bread = await category(hid, 'Bread', g.groceries);
    c.dairy = await category(hid, 'Dairy', g.groceries);
    c.toys = await category(hid, 'Toys');
    c.fir = await category(hid, 'Fir', g.seasonal);
    c.oldbread = await category(hid, 'Old bread', g.groceries);
    c.foreign = await category(otherHid, 'Bread');
    await sql('update categories set deleted_at = now() where id = ?', [
      c.oldbread,
    ]);
    await limit('group_id', g.groceries, MONTHLY);
    await limit('group_id', g.seasonal, QUARTERLY);
    await limit('category_id', c.toys, MONTHLY);
    const s1 = await sub(c.bread, 'White');
    const s2 = await sub(c.bread, 'Rye');

    b.mixed = await bill('2026-10-05', [
      [c.bread, 10],
      [c.toys, 3],
    ]);
    // USD at 0.9 EUR, rounded per sub-category: 0.09 + 0.05, not 3 × 0.05.
    b.cents = await bill(
      '2026-10-06',
      [
        [c.bread, 0.05, { sub: s1 }],
        [c.bread, 0.05, { sub: s1 }],
        [c.bread, 0.05, { sub: s2 }],
      ],
      'USD',
    );
    await bill('2026-10-07', [[c.dairy, 5]]);
    b.manual = await bill('2026-10-08', [[c.toys, 7, { group: g.groceries }]]);
    b.none = await bill('2026-10-09', [[null, 4, { group: g.groceries }]]);
    await bill('2026-10-10', [[c.fir, 9]]);
    await bill('2026-10-11', [[c.oldbread, 2]]);
    await bill('2026-11-03', [[c.bread, 6]]);
    b.cold = await bill('2026-06-20', [[c.bread, 18]], 'USD');
  });

  afterAll(async () => {
    const arr = `{${hid},${otherHid}}`;
    const inHh = 'household_id = any(?::uuid[])';
    await sql(`delete from category_limits where ${inHh}`, [arr]);
    await sql(
      `delete from bill_sub_categories where bill_id in (select id from bills where ${inHh})`,
      [arr],
    );
    await sql(`delete from bills where ${inHh}`, [arr]);
    await sql(
      `delete from sub_categories where category_id in (select id from categories where ${inHh})`,
      [arr],
    );
    await sql(`delete from categories where ${inHh}`, [arr]);
    await sql(`delete from category_groups where ${inHh}`, [arr]);
    await sql(`delete from households where id = any(?::uuid[])`, [arr]);
    await sql('delete from users where id = ?', [userId]);
    await sql('delete from exchange_rates where source = ?', [SOURCE]);
    await sql('delete from exchange_rate_days where source = ?', [SOURCE]);
    await orm.close(true);
  });

  const list = (
    q: Partial<BillsByGroupQueryDto> = {},
    groupId = g.groceries,
  ): Promise<BillsByGroupResponseDto> =>
    crud.listBillsByGroup(hid, groupId, {
      period_type: MONTHLY,
      date: '2026-10-15',
      ...q,
    });

  it("totals the group's lines of the period, rounded per sub-category", async () => {
    const r = await list();
    expect(r.group_total).toBe(28.14);
    expect(r.unconverted_lines).toBe(0);
    expect(r.meta.total).toBe(6);
  });

  it('answers the group, the period and the currency', async () => {
    expect(await list()).toMatchObject({
      group: { id: g.groceries, name: 'Groceries' },
      category: null,
      period_type: MONTHLY,
      start: '2026-10-01',
      end: '2026-11-01',
      household_currency: 'EUR',
    });
  });

  it('a bill shows whole with the group share', async () => {
    const mixed = (await list()).data.find((x) => x.id === b.mixed);
    expect(mixed?.total_amount).toBe(13);
    expect(mixed?.group_amount).toBe(10);
  });

  it.each([
    ['bread', 10.14],
    ['dairy', 5],
    ['toys', 7],
    ['oldbread', 2],
  ] as const)(
    'with the category %s it totals that breakdown row',
    async (name, total) => {
      const r = await list({ category_id: c[name] });
      expect(r.group_total).toBe(total);
    },
  );

  it('with category none it totals the lines without a category', async () => {
    const r = await list({ category_id: 'none' });
    expect(r.group_total).toBe(4);
    expect(r.data.map((x) => x.id)).toEqual([b.none]);
    expect(r.category).toBeNull();
  });

  it('a manual group line is in the group list, not in its own category with a period', async () => {
    expect((await list()).data.map((x) => x.id)).toContain(b.manual);
    const toys = await crud.listBillsByCategory(hid, c.toys, {
      period_type: MONTHLY,
      date: '2026-10-15',
    });
    expect(toys.category_total).toBe(3);
  });

  it('an archived category filter lists its bills', async () => {
    const r = await list({ category_id: c.oldbread });
    expect(r.category).toEqual({
      id: c.oldbread,
      name: 'Old bread',
      archived: true,
    });
  });

  // A limit of any type in the period takes the line (HAN-196), as in the
  // report and the outside-limits list: the monthly report has no row for
  // the group, and its lines are not "other".
  it('a group with only a quarterly limit still takes its lines monthly', async () => {
    expect((await list({}, g.seasonal)).group_total).toBe(9);
    expect(
      (await list({ period_type: QUARTERLY }, g.seasonal)).group_total,
    ).toBe(9);
  });

  it('takes a group id in upper case', async () => {
    const r = await list({}, g.groceries.toUpperCase());
    expect(r.group_total).toBe(28.14);
    expect(r.group.id).toBe(g.groceries);
  });

  it('the next period is apart', async () => {
    expect((await list({ date: '2026-11-15' })).group_total).toBe(6);
  });

  it('loads a missing rate before reading (HAN-161)', async () => {
    const r = await list({ date: '2026-06-20' });
    expect(r.data.find((x) => x.id === b.cold)?.group_amount).toBe(16.2);
    expect(r.unconverted_lines).toBe(0);
  });

  it.each([
    ['a deleted group', () => list({}, g.gone)],
    ["another household's group", () => list({}, g.foreign)],
    ['an unknown group', () => list({}, randomUUID())],
    ["another household's category", () => list({ category_id: c.foreign })],
  ])('rejects %s', async (_case, call) => {
    await expect(call()).rejects.toBeInstanceOf(NotFoundException);
  });
});
