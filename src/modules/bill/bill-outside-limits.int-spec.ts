import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/core';
import { BadRequestException } from '@nestjs/common';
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
import type { OutsideLimitsQueryDto } from './dto/outside-limits-query.dto';
import type { BillsOutsideLimitsResponseDto } from './dto/bills-outside-limits-response.dto';

jest.setTimeout(60_000);

const SOURCE = 'TEST-BOL';
// MDL per unit; HUF is never published, so a HUF bill has no rate.
const RATES: Record<string, Record<string, number>> = {
  '2026-10-01': { EUR: 20.0, USD: 18.0 },
};
// A day saved by the provider but not loaded up front: a list must load it
// itself before reading (HAN-161).
const COLD_RATES: Record<string, Record<string, number>> = {
  '2026-06-20': { EUR: 20.0, USD: 18.0 },
};
const PUBLISHED = { ...RATES, ...COLD_RATES };

const { MONTHLY, QUARTERLY } = LimitPeriodType;

/** `[category | null, amount, sub-category?]`. */
type Line = [string | null, number, string?];

// Bills outside limits (HAN-155): bills of a limit period with a line without
// a category or in a category without a limit in the period, whole, with the
// contribution of those lines and their total (the report's other_spent).
describe('bills outside limits (PostgreSQL)', () => {
  let orm: MikroORM;
  let crud: BillCrudService;
  const userId = randomUUID();
  const hid = randomUUID();
  const otherHid = randomUUID();
  let food = '';
  let home = '';
  let travel = '';
  let gifts = '';
  const b = {
    o1: '',
    o2: '',
    o3: '',
    o4: '',
    o5: '',
    o6: '',
    o7: '',
    o8: '',
    g1: '',
    foreign: '',
    cold: '',
  };

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T> => orm.em.getConnection().execute(query, params) as Promise<T>;

  async function category(householdId: string, name: string): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into categories (id, name, household_id) values (?, ?, ?)`,
      [id, name, householdId],
    );
    return id;
  }

  async function limit(
    categoryId: string,
    type: LimitPeriodType,
    from: string,
    to: string | null = null,
  ): Promise<void> {
    await sql(
      `insert into category_limits (id, household_id, category_id, period_type,
                                    amount, currency, effective_from, effective_to)
       values (?, ?, ?, ?, 100, 'EUR', ?, ?)`,
      [randomUUID(), hid, categoryId, type, from, to],
    );
  }

  async function bill(
    day: string,
    lines: Line[],
    opts: {
      currency?: string;
      duplicateOf?: string;
      deleted?: boolean;
      householdId?: string;
    } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into bills (id, household_id, created_by_user_id, bill_date, amount,
                          status, currency, deleted_at, duplicate_of_id)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        opts.householdId ?? hid,
        userId,
        day,
        lines.reduce((s, [, amount]) => s + amount, 0),
        opts.duplicateOf ? 'duplicate' : 'confirmed',
        opts.currency ?? 'EUR',
        opts.deleted ? new Date() : null,
        opts.duplicateOf ?? null,
      ],
    );
    for (const [cat, amount, sub] of lines) {
      await sql(
        `insert into bill_sub_categories (id, bill_id, category_id, sub_category_id, raw_name, product_count, amount)
         values (?, ?, ?, ?, 'item', 1, ?)`,
        [randomUUID(), id, cat, sub ?? null, amount],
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
                ([currency, rate]) => ({
                  currency,
                  rate,
                  nominal: 1,
                }),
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
      `insert into users (id, first_name, email, password) values (?, 'Bol', ?, 'x')`,
      [userId, `bills-outside-limits-${userId}@example.com`],
    );
    for (const id of [hid, otherHid]) {
      await sql(
        `insert into households (id, name, created_by, currency) values (?, 'Bol', ?, 'EUR')`,
        [id, userId],
      );
    }
    food = await category(hid, 'Food');
    home = await category(hid, 'Home');
    travel = await category(hid, 'Travel');
    gifts = await category(hid, 'Gifts');
    await limit(food, MONTHLY, '2026-09-01');
    await limit(travel, QUARTERLY, '2026-10-01');
    await limit(gifts, MONTHLY, '2026-09-01', '2026-11-01');
    await limit(home, MONTHLY, '2026-11-01');

    b.o1 = await bill('2026-10-05', [
      [food, 30],
      [home, 50],
    ]);
    b.o2 = await bill('2026-10-06', [[null, 7.5]]);
    b.o3 = await bill('2026-10-07', [[food, 20]]);
    b.o4 = await bill('2026-10-08', [[travel, 15]]);
    b.o5 = await bill('2026-10-09', [[home, 10]], { currency: 'HUF' });
    b.o6 = await bill('2026-10-10', [[home, 9]], { duplicateOf: b.o1 });
    b.o7 = await bill('2026-10-11', [[home, 4]], { deleted: true });
    b.o8 = await bill('2026-11-01', [[null, 3]]);
    b.g1 = await bill('2026-12-10', [[gifts, 6]]);
    b.cold = await bill('2026-06-20', [[null, 18]], { currency: 'USD' });
    b.foreign = await bill('2026-10-12', [[null, 5]], {
      householdId: otherHid,
    });
  });

  afterAll(async () => {
    const arr = `{${hid},${otherHid}}`;
    const inHh = 'household_id = any(?::uuid[])';
    await sql(`delete from category_limits where ${inHh}`, [arr]);
    await sql(
      `delete from bill_sub_categories where bill_id in (select id from bills where ${inHh})`,
      [arr],
    );
    await sql(
      `delete from bills where ${inHh} and duplicate_of_id is not null`,
      [arr],
    );
    await sql(`delete from bills where ${inHh}`, [arr]);
    await sql(
      `delete from sub_categories where category_id in (select id from categories where ${inHh})`,
      [arr],
    );
    await sql(`delete from categories where ${inHh}`, [arr]);
    await sql(`delete from households where id = any(?::uuid[])`, [arr]);
    await sql('delete from users where id = ?', [userId]);
    await sql('delete from exchange_rates where source = ?', [SOURCE]);
    await sql('delete from exchange_rate_days where source = ?', [SOURCE]);
    await orm.close(true);
  });

  const list = (
    q: Partial<OutsideLimitsQueryDto> = {},
    now?: Date,
  ): Promise<BillsOutsideLimitsResponseDto> =>
    crud.listBillsOutsideLimits(
      hid,
      {
        period_type: MONTHLY,
        date: '2026-10-15',
        ...q,
      },
      now,
    );
  const ids = (r: { data: { id: string }[] }): string[] =>
    r.data.map((x) => x.id);

  it('lists the period bills with an outside line, whole, with the outside contribution', async () => {
    const r = await list();
    expect(ids(r)).toEqual([b.o5, b.o2, b.o1]);
    const o1 = r.data.find((x) => x.id === b.o1);
    expect(o1?.total_amount).toBe(80);
    expect(o1?.other_amount).toBe(50);
    expect(r).toMatchObject({
      period_type: MONTHLY,
      start: '2026-10-01',
      end: '2026-11-01',
      household_currency: 'EUR',
    });
  });

  it('a line without a category is outside', async () => {
    const r = await list();
    expect(r.data.find((x) => x.id === b.o2)?.other_amount).toBe(7.5);
  });

  it('a category whose limit starts at the period end is outside', async () => {
    // Home is limited from 2026-11-01 = end of October.
    expect(ids(await list())).toContain(b.o1);
  });

  // A limit of a group has no category; NOT IN with a null would drop every
  // line that has one (HAN-193).
  it('a limit of a group does not hide outside lines', async () => {
    const groupId = randomUUID();
    await sql(
      `insert into category_groups (id, household_id, name) values (?, ?, 'Group')`,
      [groupId, hid],
    );
    try {
      await sql(
        `insert into category_limits (household_id, group_id, period_type, amount, currency, effective_from)
         values (?, ?, 'MONTHLY', 400, 'EUR', '2026-09-01')`,
        [hid, groupId],
      );
      const r = await list();
      expect(ids(r)).toEqual([b.o5, b.o2, b.o1]);
      expect(r.other_total).toBe(57.5);
    } finally {
      await sql('delete from category_groups where id = ?', [groupId]);
    }
  });

  it('a bill with limited lines only is not listed', async () => {
    expect(ids(await list())).not.toContain(b.o3);
  });

  it('a category with a limit of another type is not outside', async () => {
    // Travel has a QUARTERLY limit; the report is MONTHLY.
    expect(ids(await list())).not.toContain(b.o4);
  });

  it('a limit ending mid-period makes the category limited for the whole period', async () => {
    // Gifts: MONTHLY 2026-09-01 → 2026-11-01 overlaps Q4.
    const q4 = await list({ period_type: QUARTERLY });
    expect(ids(q4)).not.toContain(b.g1);
    const december = await list({ date: '2026-12-15' });
    expect(ids(december)).toEqual([b.g1]);
    expect(december.other_total).toBe(6);
  });

  it('totals the converted outside lines; without a rate null and counted', async () => {
    const r = await list();
    expect(r.data.find((x) => x.id === b.o5)?.other_amount).toBeNull();
    expect(r.other_total).toBe(57.5);
    expect(r.unconverted_lines).toBe(1);
  });

  it('excludes duplicates by default and includes them on request', async () => {
    expect(ids(await list())).not.toContain(b.o6);
    const r = await list({ include_duplicates: true });
    expect(ids(r)).toContain(b.o6);
    expect(r.other_total).toBe(66.5);
  });

  it('never lists deleted bills', async () => {
    expect(ids(await list({ include_duplicates: true }))).not.toContain(b.o7);
  });

  it('the period end is exclusive', async () => {
    expect(ids(await list())).not.toContain(b.o8);
    expect(ids(await list({ date: '2026-11-15' }))).toContain(b.o8);
  });

  it('date_from / date_to narrow the period', async () => {
    const r = await list({ date_from: '2026-10-06' });
    expect(ids(r)).toEqual([b.o5, b.o2]);
    expect(r.other_total).toBe(7.5);
  });

  it('dates outside the period give an empty list with the period and currency', async () => {
    const r = await list({ date_from: '2026-12-01' });
    expect(r.data).toEqual([]);
    expect(r.meta.total).toBe(0);
    expect(r).toMatchObject({
      other_total: 0,
      unconverted_lines: 0,
      household_currency: 'EUR',
      start: '2026-10-01',
      end: '2026-11-01',
    });
  });

  it('rejects date_from after date_to', async () => {
    await expect(
      list({ date_from: '2026-10-20', date_to: '2026-10-10' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('defaults date to today', async () => {
    const r = await list({ date: undefined }, new Date('2026-10-20T12:00:00Z'));
    expect(r.start).toBe('2026-10-01');
  });

  it('paginates; the total covers every page', async () => {
    const r = await list({ limit: 1, page: 2 });
    expect(ids(r)).toEqual([b.o2]);
    expect(r.meta).toEqual({ total: 3, page: 2, limit: 1, total_pages: 3 });
    expect(r.other_total).toBe(57.5);
  });

  it('loads a missing rate before reading (HAN-161)', async () => {
    const r = await list({ date: '2026-06-20' });
    expect(r.data.find((x) => x.id === b.cold)?.other_amount).toBe(16.2);
    expect(r.other_total).toBe(16.2);
    expect(r.unconverted_lines).toBe(0);
  });

  it('ignores another household', async () => {
    const r = await list();
    expect(ids(r)).not.toContain(b.foreign);
    expect(r.other_total).toBe(57.5);
  });

  it('rounds the total per sub-category, as the limits report does', async () => {
    // USD → EUR = 0.9: each 0.05 USD line is 0.045 EUR. Per sub-category:
    // 0.05 + 0.05 = 0.10; one rounding of the bill's sum: 0.09.
    const snacks = await category(hid, 'Snacks');
    const subs: string[] = [];
    for (const name of ['chips', 'nuts']) {
      const id = randomUUID();
      await sql(
        `insert into sub_categories (id, name, category_id) values (?, ?, ?)`,
        [id, name, snacks],
      );
      subs.push(id);
    }
    await bill(
      '2026-10-02',
      subs.map((sub): Line => [snacks, 0.05, sub]),
      { currency: 'USD' },
    );
    // Runs last: it adds an October bill. date_to keeps the other bills out.
    const r = await list({ date_to: '2026-10-02' });
    expect(r.other_total).toBe(0.1);
    expect(r.data[0]?.other_amount).toBe(0.09);
  });

  // The line rule (HAN-196) in a household of its own, so the bills above
  // keep their totals.
  describe('with groups (HAN-196)', () => {
    const gh = randomUUID();
    const g = { inGroup: '', manual: '', manualOnly: '', unlimited: '' };

    const listG = (): Promise<BillsOutsideLimitsResponseDto> =>
      crud.listBillsOutsideLimits(gh, {
        period_type: MONTHLY,
        date: '2026-10-15',
      });

    async function group(name: string): Promise<string> {
      const id = randomUUID();
      await sql(
        `insert into category_groups (id, household_id, name) values (?, ?, ?)`,
        [id, gh, name],
      );
      return id;
    }

    async function groupLimit(groupId: string): Promise<void> {
      await sql(
        `insert into category_limits (household_id, group_id, period_type, amount, currency, effective_from)
         values (?, ?, 'MONTHLY', 400, 'EUR', '2026-09-01')`,
        [gh, groupId],
      );
    }

    beforeAll(async () => {
      await sql(
        `insert into households (id, name, created_by, currency) values (?, 'Bol', ?, 'EUR')`,
        [gh, userId],
      );
      const groceries = await group('Groceries');
      const pets = await group('Pets');
      const misc = await group('Misc');
      await groupLimit(groceries);
      await groupLimit(pets);
      const bread = await category(gh, 'Bread');
      const toys = await category(gh, 'Toys');
      await sql('update categories set group_id = ? where id = ?', [
        groceries,
        bread,
      ]);
      const billIn = async (
        day: string,
        cat: string | null,
        manual: string | null,
      ): Promise<string> => {
        const id = await bill(day, [[cat, 10]], { householdId: gh });
        if (manual) {
          await sql(
            'update bill_sub_categories set group_id = ? where bill_id = ?',
            [manual, id],
          );
        }
        return id;
      };
      g.inGroup = await billIn('2026-10-03', bread, null);
      g.manual = await billIn('2026-10-04', toys, pets);
      g.manualOnly = await billIn('2026-10-05', null, pets);
      g.unlimited = await billIn('2026-10-06', toys, misc);
    });

    afterAll(async () => {
      await sql('delete from category_limits where household_id = ?', [gh]);
      await sql(
        `delete from bill_sub_categories where bill_id in (select id from bills where household_id = ?)`,
        [gh],
      );
      await sql('delete from bills where household_id = ?', [gh]);
      await sql('delete from categories where household_id = ?', [gh]);
      await sql('delete from category_groups where household_id = ?', [gh]);
      await sql('delete from households where id = ?', [gh]);
    });

    it('a line of a category in a limited group is not outside', async () => {
      expect(ids(await listG())).not.toContain(g.inGroup);
    });

    it('a line with a limited manual group is not outside, even without a category', async () => {
      const r = ids(await listG());
      expect(r).not.toContain(g.manual);
      expect(r).not.toContain(g.manualOnly);
    });

    it('a manual group without a limit, a category without one: outside', async () => {
      const r = await listG();
      expect(ids(r)).toEqual([g.unlimited]);
      expect(r.data[0]?.other_amount).toBe(10);
      expect(r.other_total).toBe(10);
    });
  });
});
