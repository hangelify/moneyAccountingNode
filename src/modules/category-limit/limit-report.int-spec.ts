import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/core';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Test } from '@nestjs/testing';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { defined } from '../../common/testing/defined';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { EXCHANGE_RATE_PROVIDER, ExchangeRateService } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import { SpendingBreakdownService } from '../bill';
import { CategoryLimitService } from './category-limit.service';
import { LimitReportService } from './limit-report.service';
import type {
  LimitReportCategoryDto,
  LimitReportDto,
  LimitReportGroupDto,
} from './dto/limit-report.dto';

jest.setTimeout(60_000);

const SOURCE = 'TEST-LR';

// MDL per unit, as the stub provider answers; other days are never published.
// USD → EUR = 0.9, MDL → EUR = 0.05.
const RATES: Record<string, Record<string, number>> = {
  '2026-06-01': { EUR: 20.0, USD: 18.0 },
  '2026-11-13': { EUR: 20.0, USD: 18.0 },
};

const NOW = new Date('2026-11-15T10:00:00Z');
const at = (day: string): Date => new Date(`${day}T10:00:00Z`);
const { MONTHLY, QUARTERLY, SEMI_ANNUAL, YEARLY } = LimitPeriodType;

interface BillOpts {
  currency?: string | null;
  status?: 'confirmed' | 'draft' | 'failed' | 'duplicate';
  deleted?: boolean;
  duplicateOf?: string;
}

/** `[category, amount, sub-category?]`; a null category = uncategorized. */
type Line = [string | null, number, string?];

// Limits report (HAN-25): spending per category against the limit of the
// period, with the balance carried along the chain of periods.
describe('limits report (PostgreSQL)', () => {
  let orm: MikroORM;
  let limits: CategoryLimitService;
  let reports: LimitReportService;
  let spending: SpendingBreakdownService;
  const userId = randomUUID();
  // Every household the specs create, for the cleanup.
  const households = new Set<string>();
  // Household of each category, so helpers take the category alone.
  const householdOf = new Map<string, string>();

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T> => orm.em.getConnection().execute(query, params) as Promise<T>;

  beforeAll(async () => {
    const provider = new StubProvider(SOURCE);
    provider.answer = (date) =>
      Promise.resolve(
        RATES[date]
          ? {
              date,
              rates: Object.entries(RATES[date]).map(([currency, rate]) => ({
                currency,
                rate,
                nominal: 1,
              })),
            }
          : null,
      );
    const mod = await Test.createTestingModule({
      imports: [
        MikroOrmModule.forRoot({
          ...createMikroOrmConfig(),
          allowGlobalContext: true,
        }),
        ExchangeRateModule,
      ],
      providers: [
        CategoryLimitService,
        LimitReportService,
        SpendingBreakdownService,
      ],
    })
      .overrideProvider(EXCHANGE_RATE_PROVIDER)
      .useValue(provider)
      .compile();
    orm = mod.get(MikroORM);
    limits = mod.get(CategoryLimitService);
    reports = mod.get(LimitReportService);
    spending = mod.get(SpendingBreakdownService);
    await mod
      .get(ExchangeRateService)
      .ensureDays(Object.keys(RATES), { max: 10 });

    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Report', ?, 'x')`,
      [userId, `limit-report-${userId}@example.com`],
    );
  });

  afterAll(async () => {
    const hids = [...households.values()];
    const inHh = 'household_id = any(?::uuid[])';
    const arr = `{${hids.join(',')}}`;
    await sql(`delete from category_limit_carry_stops where ${inHh}`, [arr]);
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

  /** A fresh household, so household-wide numbers are the test's own. */
  async function household(currency = 'EUR'): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'Report', ?, ?)`,
      [id, userId, currency],
    );
    households.add(id);
    return id;
  }

  async function category(hid: string, name?: string): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into categories (id, name, household_id) values (?, ?, ?)`,
      [id, name ?? `Report ${id.slice(0, 8)}`, hid],
    );
    householdOf.set(id, hid);
    return id;
  }

  async function subCategory(categoryId: string): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into sub_categories (id, name, category_id) values (?, ?, ?)`,
      [id, `sub ${id}`, categoryId],
    );
    return id;
  }

  /** A bill of `lines`; returns the bill id and the line ids in order. */
  async function bill(
    hid: string,
    day: string,
    lines: Line[],
    opts: BillOpts = {},
  ): Promise<{ id: string; lines: string[] }> {
    const id = randomUUID();
    const status = opts.status ?? 'confirmed';
    await sql(
      `insert into bills (id, household_id, created_by_user_id, bill_date, amount,
                          status, currency, deleted_at, duplicate_of_id, parse_error_code)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        hid,
        userId,
        day,
        lines.reduce((s, [, amount]) => s + amount, 0),
        status,
        opts.currency === undefined ? 'EUR' : opts.currency,
        opts.deleted ? new Date() : null,
        opts.duplicateOf ?? null,
        status === 'failed' ? 'ai_failed' : null,
      ],
    );
    const lineIds: string[] = [];
    for (const [cat, amount, sub] of lines) {
      const lineId = randomUUID();
      await sql(
        `insert into bill_sub_categories (id, bill_id, category_id, sub_category_id, raw_name, product_count, amount)
         values (?, ?, ?, ?, 'item', 1, ?)`,
        [lineId, id, cat, sub ?? null, amount],
      );
      lineIds.push(lineId);
    }
    return { id, lines: lineIds };
  }

  /** Sets the amount of a one-line bill, line and total alike. */
  async function setAmount(
    b: { id: string; lines: string[] },
    amount: number,
  ): Promise<void> {
    await sql(`update bill_sub_categories set amount = ? where id = ?`, [
      amount,
      defined(b.lines[0], 'line'),
    ]);
    await sql(`update bills set amount = ? where id = ?`, [amount, b.id]);
  }

  async function stop(
    hid: string,
    categoryId: string,
    type: LimitPeriodType,
    periodStart: string,
  ): Promise<void> {
    await sql(
      `insert into category_limit_carry_stops (id, household_id, category_id, period_type, period_start)
       values (?, ?, ?, ?, ?)`,
      [randomUUID(), hid, categoryId, type, periodStart],
    );
  }

  const unstop = (categoryId: string): Promise<unknown> =>
    sql('delete from category_limit_carry_stops where category_id = ?', [
      categoryId,
    ]);

  /** Creates the category's limit as if on `day`; returns the version id. */
  async function limit(
    categoryId: string,
    type: LimitPeriodType,
    amount: number,
    day: string,
  ): Promise<string> {
    const dto = await limits.create(
      householdOf.get(categoryId) ?? '',
      userId,
      { category_id: categoryId, period_type: type, amount },
      at(day),
    );
    return dto.id;
  }

  const report = (
    hid: string,
    type: LimitPeriodType,
    date?: string,
  ): Promise<LimitReportDto> => reports.report(hid, type, date, NOW);

  /** `period`: the period type and its first day. */
  const carry = (
    hid: string,
    categoryId: string,
    [type, periodStart]: [LimitPeriodType, string],
    carryOver: boolean,
  ): Promise<LimitReportCategoryDto> =>
    reports.setCarryOver(
      hid,
      userId,
      categoryId,
      { period_type: type, period_start: periodStart, carry_over: carryOver },
      NOW,
    );

  /** The category's row of the report; fails when it is not listed. */
  function row(r: LimitReportDto, categoryId: string): LimitReportCategoryDto {
    const found = r.categories.find((c) => c.category_id === categoryId);
    if (!found) throw new Error(`${categoryId} is not in the report`);
    return found;
  }

  it.each([
    {
      type: MONTHLY,
      day: '2026-02-10',
      start: '2026-02-01',
      end: '2026-03-01',
      last: '2026-02-28',
    },
    {
      type: QUARTERLY,
      day: '2026-04-10',
      start: '2026-04-01',
      end: '2026-07-01',
      last: '2026-06-30',
    },
    {
      type: SEMI_ANNUAL,
      day: '2026-01-10',
      start: '2026-01-01',
      end: '2026-07-01',
      last: '2026-06-30',
    },
    {
      type: YEARLY,
      day: '2025-01-10',
      start: '2025-01-01',
      end: '2026-01-01',
      last: '2025-12-31',
    },
  ])(
    '$type bounds: last day in, next first day out',
    async ({ type, day, start, end, last }) => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, type, 1000, day);
      const dayBefore = new Date(Date.parse(`${start}T00:00:00Z`) - 86_400_000)
        .toISOString()
        .slice(0, 10);
      await bill(hid, start, [[cat, 1]]);
      await bill(hid, last, [[cat, 10]]);
      await bill(hid, end, [[cat, 100]]);
      await bill(hid, dayBefore, [[cat, 1000]]);

      const r = await report(hid, type, day);

      expect([r.start, r.end, r.period_type]).toEqual([start, end, type]);
      expect(row(r, cat)).toMatchObject({ spent: 11, carried_in: 0 });
    },
  );

  it('past period uses the version then in force; month → quarter switch per HAN-24 example', async () => {
    const hid = await household();
    const cat = await category(hid);
    const v1 = await limit(cat, MONTHLY, 300, '2026-09-10');
    const v2 = (
      await limits.update(
        hid,
        userId,
        cat,
        { period_type: MONTHLY, amount: 350 },
        at('2026-11-05'),
      )
    ).id;

    expect(row(await report(hid, MONTHLY, '2026-09-15'), cat)).toMatchObject({
      limit_id: v1,
      limit_amount: 300,
      carried_in: 0,
    });
    expect(row(await report(hid, MONTHLY, '2026-11-15'), cat)).toMatchObject({
      limit_id: v2,
      limit_amount: 350,
      base_limit: 350,
      // September and October unspent: 300 + 300.
      carried_in: 600,
    });

    // 15 November: "quarter 1000" from 2026-10-01; V2 dropped, V1 ends 10-01.
    const v3 = (
      await limits.update(
        hid,
        userId,
        cat,
        { period_type: QUARTERLY, amount: 1000 },
        NOW,
      )
    ).id;

    expect(row(await report(hid, MONTHLY, '2026-09-15'), cat)).toMatchObject({
      limit_id: v1,
      limit_amount: 300,
    });
    expect((await report(hid, MONTHLY, '2026-10-15')).categories).toEqual([]);
    expect((await report(hid, MONTHLY, '2026-11-15')).categories).toEqual([]);
    // September 300 unspent now carries into Q4 (HAN-157).
    expect(row(await report(hid, QUARTERLY, '2026-11-15'), cat)).toMatchObject({
      limit_id: v3,
      limit_amount: 1000,
      carried_in: 300,
      limit: 1300,
      carried_from: { period_type: MONTHLY, period_start: '2026-09-01' },
    });
    expect((await report(hid, QUARTERLY, '2026-09-15')).categories).toEqual([]);
  });

  it('spec example: Sept 110 of 100 → Oct limit 90; mark Sept → 100; unmark → 90; Sept 80 → 120', async () => {
    const hid = await household();
    const cat = await category(hid);
    await limit(cat, MONTHLY, 100, '2026-09-05');
    const sept = await bill(hid, '2026-09-10', [[cat, 110]]);

    expect(row(await report(hid, MONTHLY, '2026-10-10'), cat)).toMatchObject({
      base_limit: 100,
      carried_in: -10,
      limit: 90,
      spent: 0,
      remaining: 90,
      percent: 0,
      carry_over: true,
      carry_incomplete: false,
    });

    await stop(hid, cat, MONTHLY, '2026-09-01');
    expect(row(await report(hid, MONTHLY, '2026-10-10'), cat)).toMatchObject({
      carried_in: 0,
      limit: 100,
    });
    expect(row(await report(hid, MONTHLY, '2026-09-10'), cat)).toMatchObject({
      carry_over: false,
      spent: 110,
      remaining: -10,
      percent: 110,
    });

    await unstop(cat);
    expect(row(await report(hid, MONTHLY, '2026-10-10'), cat).limit).toBe(90);

    await setAmount(sept, 80);
    expect(row(await report(hid, MONTHLY, '2026-10-10'), cat)).toMatchObject({
      carried_in: 20,
      limit: 120,
    });
  });

  it('editing an old bill changes the carry into the current period', async () => {
    const hid = await household();
    const cat = await category(hid);
    await limit(cat, MONTHLY, 100, '2026-09-05');
    const sept = await bill(hid, '2026-09-10', [[cat, 50]]);
    await bill(hid, '2026-10-10', [[cat, 100]]);

    // Sept: 100 - 50 = 50 → Oct: 150 - 100 = 50 → Nov 150.
    expect(row(await report(hid, MONTHLY), cat)).toMatchObject({
      carried_in: 50,
      limit: 150,
    });

    await setAmount(sept, 70);
    expect(row(await report(hid, MONTHLY), cat)).toMatchObject({
      carried_in: 30,
      limit: 130,
    });
  });

  it('removed limit shows until period end; recreated starts without carry', async () => {
    const hid = await household();
    const cat = await category(hid);
    await limit(cat, MONTHLY, 100, '2026-10-05');
    await bill(hid, '2026-10-10', [[cat, 30]]);
    await limits.remove(hid, userId, cat, NOW);

    expect(row(await report(hid, MONTHLY, '2026-11-20'), cat)).toMatchObject({
      carried_in: 70,
      limit: 170,
    });
    expect((await report(hid, MONTHLY, '2026-12-10')).categories).toEqual([]);

    // December has no version, so the chain is broken.
    await limit(cat, MONTHLY, 100, '2027-01-10');
    expect(row(await report(hid, MONTHLY, '2027-01-10'), cat)).toMatchObject({
      carried_in: 0,
      limit: 100,
    });
  });

  it('spent equals the spending breakdown total of the category to the cent', async () => {
    const hid = await household();
    const cat = await category(hid);
    const subs = [
      await subCategory(cat),
      await subCategory(cat),
      await subCategory(cat),
    ];
    await limit(cat, MONTHLY, 100, '2026-06-10');
    // × 0.9: 0.945, 1.935, 2.925 — half cents, rounded per sub-category.
    await bill(
      hid,
      '2026-06-01',
      [
        [cat, 1.05, subs[0]],
        [cat, 2.15, subs[1]],
        [cat, 3.25, subs[2]],
      ],
      { currency: 'USD' },
    );

    const r = await report(hid, MONTHLY, '2026-06-15');
    const breakdown = await spending.getSpendingBreakdown(hid, {
      period: 'custom',
      from: '2026-06-01',
      to: '2026-06-30',
    });
    const inBreakdown = breakdown.in_household_currency.categories.find(
      (c) => c.id === cat,
    );

    expect(row(r, cat).spent).toBe(inBreakdown?.total);
    expect(row(r, cat).spent).toBe(5.82);
  });

  it('counts the converted part only', async () => {
    const hid = await household();
    const cat = await category(hid);
    await limit(cat, MONTHLY, 100, '2026-06-05');
    // 10 USD × 0.9 = 9 EUR.
    await bill(hid, '2026-06-01', [[cat, 10]], { currency: 'USD' });
    // No USD rate in the 7 days up to 06-20.
    await bill(hid, '2026-06-20', [[cat, 20]], { currency: 'USD' });

    const r = await report(hid, MONTHLY, '2026-06-15');

    expect(row(r, cat)).toMatchObject({ spent: 9, unconverted_lines: 1 });
    expect(r.unconverted).toEqual([
      { currency: 'USD', bill_count: 1, amount: 20 },
    ]);
    expect(r.other_spent).toBe(0);
    expect(r.total.spent).toBe(9);
  });

  it('bill without currency is unconverted', async () => {
    const hid = await household();
    const cat = await category(hid);
    await limit(cat, MONTHLY, 100, '2026-06-05');
    await bill(hid, '2026-06-03', [[cat, 31]], { currency: null });

    const r = await report(hid, MONTHLY, '2026-06-15');

    expect(row(r, cat)).toMatchObject({ spent: 0, unconverted_lines: 1 });
    expect(r.unconverted).toEqual([
      { currency: null, bill_count: 1, amount: 31 },
    ]);
  });

  it('limit in another currency converts at the period start rate; without a rate base_limit is null and out of the total', async () => {
    const hid = await household('MDL');
    const june = await category(hid, 'June');
    const april = await category(hid, 'April');
    await limit(june, MONTHLY, 200, '2026-06-10');
    await limit(april, MONTHLY, 200, '2026-04-10');
    await sql(`update households set currency = 'EUR' where id = ?`, [hid]);
    await bill(hid, '2026-04-15', [[april, 5]]);

    const jun = await report(hid, MONTHLY, '2026-06-15');
    expect(jun.currency).toBe('EUR');
    expect(row(jun, june)).toMatchObject({
      limit_amount: 200,
      limit_currency: 'MDL',
      // 200 MDL at 06-01: / 20.
      base_limit: 10,
      carried_in: 0,
      limit: 10,
    });
    // April and May had no rate: the chain restarts in June, inexactly.
    expect(row(jun, april)).toMatchObject({
      base_limit: 10,
      carried_in: 0,
      carry_incomplete: true,
    });

    const apr = await report(hid, MONTHLY, '2026-04-15');
    expect(apr.categories.map((c) => c.category_id)).toEqual([april]);
    expect(row(apr, april)).toMatchObject({
      limit_amount: 200,
      limit_currency: 'MDL',
      base_limit: null,
      limit: null,
      remaining: null,
      percent: null,
      spent: 5,
    });
    expect(apr.total).toEqual({
      base_limit: 0,
      carried_in: 0,
      limit: 0,
      spent: 0,
      remaining: 0,
      percent: null,
    });

    // A future period converts at today's rate (11-15 → saved 11-13).
    const dec = await report(hid, MONTHLY, '2026-12-15');
    expect(row(dec, june).base_limit).toBe(10);
  });

  it('drafts, failed, duplicates and deleted bills are not counted', async () => {
    const hid = await household();
    const cat = await category(hid);
    await limit(cat, MONTHLY, 1000, '2026-11-05');
    const original = await bill(hid, '2026-11-02', [[cat, 10]]);
    await bill(hid, '2026-11-02', [[cat, 100]], { status: 'draft' });
    await bill(hid, '2026-11-02', [[cat, 200]], { status: 'failed' });
    await bill(hid, '2026-11-02', [[cat, 400]], {
      status: 'duplicate',
      duplicateOf: original.id,
    });
    await bill(hid, '2026-11-02', [[cat, 800]], { deleted: true });

    expect(row(await report(hid, MONTHLY), cat).spent).toBe(10);
  });

  it('a negative line lowers spent', async () => {
    const hid = await household();
    const cat = await category(hid);
    await limit(cat, MONTHLY, 1000, '2026-11-05');
    await bill(hid, '2026-11-02', [
      [cat, 50],
      [cat, -20],
    ]);

    expect(row(await report(hid, MONTHLY), cat).spent).toBe(30);
  });

  it('a line with a category and no sub-category counts in its category', async () => {
    const hid = await household();
    const cat = await category(hid);
    const sub = await subCategory(cat);
    await limit(cat, MONTHLY, 1000, '2026-11-05');
    await bill(hid, '2026-11-02', [
      [cat, 10, sub],
      [cat, 5],
    ]);

    expect(row(await report(hid, MONTHLY), cat).spent).toBe(15);
  });

  it('other_spent: uncategorized and categories without any limit; a quarterly-limited category is not in the monthly other_spent', async () => {
    const hid = await household();
    const monthly = await category(hid);
    const quarterly = await category(hid);
    const free = await category(hid);
    await limit(monthly, MONTHLY, 1000, '2026-09-10');
    await limit(quarterly, QUARTERLY, 1000, '2026-10-10');
    await bill(hid, '2026-11-02', [
      [monthly, 10],
      [quarterly, 20],
      [free, 40],
      [null, 80],
    ]);
    // Before the period: fetched for the chain, not in other_spent.
    await bill(hid, '2026-10-02', [
      [free, 1000],
      [null, 1000],
    ]);

    const r = await report(hid, MONTHLY);

    expect(r.categories.map((c) => c.category_id)).toEqual([monthly]);
    expect(r.other_spent).toBe(120);
  });

  // Groups get their own rows in HAN-197.
  it('archived category with a limit in force is listed', async () => {
    const hid = await household();
    const cat = await category(hid, 'Archived');
    await limit(cat, MONTHLY, 100, '2026-11-05');
    await sql(`update categories set deleted_at = now() where id = ?`, [cat]);

    expect(row(await report(hid, MONTHLY), cat)).toMatchObject({
      category_name: 'Archived',
      category_archived: true,
    });
  });

  it('future period: carry from the current one, spent from existing bills', async () => {
    const hid = await household();
    const cat = await category(hid);
    await limit(cat, MONTHLY, 100, '2026-10-05');
    await bill(hid, '2026-10-10', [[cat, 30]]);
    await bill(hid, '2026-11-10', [[cat, 50]]);
    await bill(hid, '2026-12-02', [[cat, 5]]);

    // Oct: 100 - 30 = 70 → Nov: 170 - 50 = 120 → Dec 220.
    expect(row(await report(hid, MONTHLY, '2026-12-15'), cat)).toMatchObject({
      carried_in: 120,
      limit: 220,
      spent: 5,
      remaining: 215,
    });
  });

  it('empty before the first limit', async () => {
    const hid = await household();
    const cat = await category(hid);
    await limit(cat, MONTHLY, 100, '2026-11-05');
    await bill(hid, '2020-01-10', [
      [cat, 7],
      [null, 3],
    ]);

    const r = await report(hid, MONTHLY, '2020-01-15');

    expect(r).toEqual({
      period_type: MONTHLY,
      start: '2020-01-01',
      end: '2020-02-01',
      currency: 'EUR',
      categories: [],
      total: {
        base_limit: 0,
        carried_in: 0,
        limit: 0,
        spent: 0,
        remaining: 0,
        percent: null,
      },
      groups: [],
      other_spent: 10,
      unconverted: [],
    });
  });

  it('ignores another household', async () => {
    const a = await household();
    const b = await household();
    const catA = await category(a, 'Food');
    const catB = await category(b, 'Food');
    await limit(catA, MONTHLY, 100, '2026-10-05');
    await limit(catB, MONTHLY, 100, '2026-10-05');
    await bill(a, '2026-10-10', [[catA, 30]]);
    await bill(a, '2026-11-10', [
      [catA, 10],
      [null, 1],
    ]);
    await bill(b, '2026-10-10', [[catB, 500]]);
    await bill(b, '2026-11-10', [
      [catB, 500],
      [null, 500],
    ]);
    await bill(b, '2026-11-10', [[catB, 7]], { currency: null });
    await stop(b, catB, MONTHLY, '2026-10-01');

    const r = await report(a, MONTHLY);

    expect(r.categories.map((c) => c.category_id)).toEqual([catA]);
    expect(row(r, catA)).toMatchObject({
      carried_in: 70,
      spent: 10,
      unconverted_lines: 0,
    });
    expect(r.other_spent).toBe(1);
    expect(r.unconverted).toEqual([]);
  });

  it('defaults date to today', async () => {
    const hid = await household();

    const r = await report(hid, MONTHLY);

    expect([r.start, r.end]).toEqual(['2026-11-01', '2026-12-01']);
  });

  describe('carry-over', () => {
    const stopsOf = (categoryId: string): Promise<unknown[]> =>
      sql<unknown[]>(
        `select period_type, period_start::text as period_start, created_by_id
         from category_limit_carry_stops where category_id = ? order by period_start`,
        [categoryId],
      );

    it('marks and unmarks, both idempotent; response is the next period row with the new limit', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-09-05');
      await bill(hid, '2026-09-10', [[cat, 110]]);

      for (let i = 0; i < 2; i++) {
        expect(
          await carry(hid, cat, [MONTHLY, '2026-09-01'], false),
        ).toMatchObject({
          category_id: cat,
          carried_in: 0,
          limit: 100,
          carry_over: true,
        });
      }
      expect(await stopsOf(cat)).toEqual([
        {
          period_type: MONTHLY,
          period_start: '2026-09-01',
          created_by_id: userId,
        },
      ]);
      expect(
        row(await report(hid, MONTHLY, '2026-09-10'), cat).carry_over,
      ).toBe(false);

      for (let i = 0; i < 2; i++) {
        expect(
          await carry(hid, cat, [MONTHLY, '2026-09-01'], true),
        ).toMatchObject({ carried_in: -10, limit: 90 });
      }
      expect(await stopsOf(cat)).toEqual([]);
    });

    it('allows the current period', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-11-05');
      await bill(hid, '2026-11-10', [[cat, 30]]);

      // The next period (December) is in the future; it still answers.
      expect(
        await carry(hid, cat, [MONTHLY, '2026-11-01'], false),
      ).toMatchObject({ carried_in: 0, limit: 100 });
      expect(
        await carry(hid, cat, [MONTHLY, '2026-11-01'], true),
      ).toMatchObject({
        carried_in: 70,
        limit: 170,
      });
    });

    it('400 when period_start is not a period start', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, QUARTERLY, 100, '2026-11-05');

      await expect(
        carry(hid, cat, [QUARTERLY, '2026-11-01'], false),
      ).rejects.toBeInstanceOf(BadRequestException);
      await expect(
        carry(hid, cat, [MONTHLY, '2026-11-15'], false),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('400 for a future period', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-11-05');

      await expect(
        carry(hid, cat, [MONTHLY, '2026-12-01'], false),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('404 when the category has no version of the type then', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-10-05');

      await expect(
        carry(hid, cat, [MONTHLY, '2026-09-01'], false),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        carry(hid, cat, [QUARTERLY, '2026-10-01'], false),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(await stopsOf(cat)).toEqual([]);
    });

    it('404 for a category of another household', async () => {
      const a = await household();
      const b = await household();
      const catB = await category(b);
      await limit(catB, MONTHLY, 100, '2026-10-05');

      await expect(
        carry(a, catB, [MONTHLY, '2026-10-01'], false),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        carry(a, randomUUID(), [MONTHLY, '2026-10-01'], false),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(await stopsOf(catB)).toEqual([]);
    });

    it('allows an archived category with a version then', async () => {
      const hid = await household();
      const cat = await category(hid, 'Archived');
      await limit(cat, MONTHLY, 100, '2026-10-05');
      await bill(hid, '2026-10-10', [[cat, 30]]);
      await sql(`update categories set deleted_at = now() where id = ?`, [cat]);

      expect(
        await carry(hid, cat, [MONTHLY, '2026-10-01'], false),
      ).toMatchObject({ category_archived: true, carried_in: 0, limit: 100 });
    });

    it('falls back to the marked period row when the next period has no limit', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-09-05');
      await bill(hid, '2026-09-10', [[cat, 110]]);
      // The limit lives to 2026-11-01: October carries nowhere.
      await limits.remove(hid, userId, cat, at('2026-10-10'));

      expect(
        await carry(hid, cat, [MONTHLY, '2026-10-01'], false),
      ).toMatchObject({
        category_id: cat,
        limit_amount: 100,
        carry_over: false,
        carries_to: null,
        spent: 0,
        remaining: 90,
      });
    });

    it('DELETE marks the current period, so a limit recreated next period starts from zero', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-11-05');
      await bill(hid, '2026-11-10', [[cat, 130]]);
      await limits.remove(hid, userId, cat, NOW);

      expect(await stopsOf(cat)).toEqual([
        {
          period_type: MONTHLY,
          period_start: '2026-11-01',
          created_by_id: userId,
        },
      ]);

      await limit(cat, MONTHLY, 100, '2026-12-05');
      expect(row(await report(hid, MONTHLY, '2026-12-10'), cat)).toMatchObject({
        carried_in: 0,
        limit: 100,
      });

      // The user can still carry November's debt over.
      expect(
        await carry(hid, cat, [MONTHLY, '2026-11-01'], true),
      ).toMatchObject({
        carried_in: -30,
        limit: 70,
      });
      expect(await stopsOf(cat)).toEqual([]);
    });

    it('DELETE then POST in the same period: the period carries on as usual', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-10-05');
      await bill(hid, '2026-10-10', [[cat, 130]]);
      await limits.remove(hid, userId, cat, NOW);
      await limit(cat, MONTHLY, 100, '2026-11-15');

      expect(await stopsOf(cat)).toEqual([]);
      const nov = row(await report(hid, MONTHLY, '2026-11-10'), cat);
      expect(nov).toMatchObject({
        carry_over: true,
        carried_in: -30,
        limit: 70,
        remaining: 70,
      });
      expect(row(await report(hid, MONTHLY, '2026-12-10'), cat)).toMatchObject({
        carried_in: nov.remaining,
        limit: 170,
      });
    });

    it('expired monthly, yearly set in November: 2026 starts from zero', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2025-12-05');
      await bill(hid, '2025-12-10', [[cat, 40]]);
      await limits.remove(hid, userId, cat, at('2026-03-10'));
      await limit(cat, YEARLY, 1200, '2026-11-15');

      expect(row(await report(hid, YEARLY, '2026-11-15'), cat)).toMatchObject({
        carried_in: 0,
        carried_from: null,
      });
      expect(await stopsOf(cat)).toContainEqual({
        period_type: MONTHLY,
        period_start: '2025-12-01',
        created_by_id: userId,
      });
    });

    it('removed on 15.11, quarterly set on 05.12: Q4 starts from zero', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-09-05');
      await bill(hid, '2026-09-10', [[cat, 30]]);
      await limits.remove(hid, userId, cat, at('2026-11-15'));
      await limit(cat, QUARTERLY, 300, '2026-12-05');

      expect(
        row(await report(hid, QUARTERLY, '2026-11-15'), cat),
      ).toMatchObject({ carried_in: 0, carried_from: null });
      expect(await stopsOf(cat)).toContainEqual({
        period_type: MONTHLY,
        period_start: '2026-09-01',
        created_by_id: userId,
      });
    });

    it('amount changed in October, removed on 15.11, quarterly set on 05.12: Q4 starts from zero', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-09-05');
      await bill(hid, '2026-09-10', [[cat, 30]]);
      await limits.update(
        hid,
        userId,
        cat,
        { period_type: MONTHLY, amount: 150 },
        at('2026-10-10'),
      );
      await limits.remove(hid, userId, cat, at('2026-11-15'));
      await limit(cat, QUARTERLY, 300, '2026-12-05');

      expect(
        row(await report(hid, QUARTERLY, '2026-11-15'), cat),
      ).toMatchObject({ carried_in: 0, carried_from: null });
      expect(await stopsOf(cat)).toContainEqual({
        period_type: MONTHLY,
        period_start: '2026-09-01',
        created_by_id: userId,
      });
    });

    it('removed on 15.11, quarterly set on 20.11: Q4 carries September', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-09-05');
      await bill(hid, '2026-09-10', [[cat, 30]]);
      await limits.remove(hid, userId, cat, at('2026-11-15'));
      await limit(cat, QUARTERLY, 300, '2026-11-20');

      expect(
        row(await report(hid, QUARTERLY, '2026-11-15'), cat),
      ).toMatchObject({
        carried_in: 70,
        carried_from: { period_type: MONTHLY, period_start: '2026-09-01' },
      });
    });

    it('DELETE, mark removed by the user, same type set later: the mark stays removed', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-09-05');
      await bill(hid, '2026-09-10', [[cat, 30]]);
      await limits.remove(hid, userId, cat, at('2026-10-10'));
      await carry(hid, cat, [MONTHLY, '2026-10-01'], true);
      await limit(cat, MONTHLY, 100, '2026-11-15');

      expect(row(await report(hid, MONTHLY, '2026-11-15'), cat)).toMatchObject({
        carried_in: 170,
      });
      expect(await stopsOf(cat)).not.toContainEqual(
        expect.objectContaining({
          period_type: MONTHLY,
          period_start: '2026-10-01',
        }),
      );
    });
  });
  describe('after a replacement by the limit of the group (HAN-169)', () => {
    /** A category whose MONTHLY 100, unspent, a group limit replaced on `day`. */
    async function replaced(
      from: string,
      day: string,
    ): Promise<{ hid: string; cat: string; ofGroup: string }> {
      const hid = await household();
      const cat = await category(hid);
      const groupId = randomUUID();
      await sql(
        'insert into category_groups (id, name, household_id) values (?, ?, ?)',
        [groupId, groupId, hid],
      );
      await sql('update categories set group_id = ? where id = ?', [
        groupId,
        cat,
      ]);
      const id = await limit(cat, MONTHLY, 100, from);
      const ofGroup = await limits.createForGroup(
        { householdId: hid, groupId },
        userId,
        { period_type: MONTHLY, amount: 400, replace_limit_ids: [id] },
        at(day),
      );
      return { hid, cat, ofGroup: ofGroup.id };
    }

    it('going back in the same period continues the balance', async () => {
      const { hid, cat, ofGroup } = await replaced('2026-10-05', '2026-11-10');
      await limits.create(
        hid,
        userId,
        {
          category_id: cat,
          period_type: MONTHLY,
          amount: 100,
          replace_limit_ids: [ofGroup],
        },
        at('2026-11-15'),
      );

      expect(row(await report(hid, MONTHLY, '2026-11-15'), cat)).toMatchObject({
        carried_in: 100,
        limit: 200,
      });
    });

    it('a limit set months later starts from zero, even one that reaches back', async () => {
      const { hid, cat } = await replaced('2025-10-05', '2026-01-10');
      await sql('update categories set group_id = null where id = ?', [cat]);
      await limit(cat, YEARLY, 1200, '2026-06-10');

      expect(row(await report(hid, YEARLY, '2026-06-10'), cat)).toMatchObject({
        carried_in: 0,
        carried_from: null,
        limit: 1200,
      });
    });
  });
  describe('across period types (HAN-157)', () => {
    /** Changes the category's limit as if on `day`. */
    const upd = (
      categoryId: string,
      type: LimitPeriodType,
      amount: number,
      day: string,
    ): Promise<unknown> =>
      limits.update(
        householdOf.get(categoryId) ?? '',
        userId,
        categoryId,
        { period_type: type, amount },
        at(day),
      );

    interface Setup {
      hid: string;
      cat: string;
    }

    /** Monthly 100 from September, `septSpent` in it, quarterly 300 from Q4. */
    async function monthToQuarter(septSpent: number): Promise<Setup> {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-09-05');
      await bill(hid, '2026-09-10', [[cat, septSpent]]);
      await upd(cat, QUARTERLY, 300, '2026-11-15');
      await bill(hid, '2026-10-10', [[cat, 50]]);
      return { hid, cat };
    }

    it('month → quarter carries a debt', async () => {
      const { hid, cat } = await monthToQuarter(110);

      expect(
        row(await report(hid, QUARTERLY, '2026-11-15'), cat),
      ).toMatchObject({
        base_limit: 300,
        carried_in: -10,
        limit: 290,
        spent: 50,
        remaining: 240,
        carried_from: { period_type: MONTHLY, period_start: '2026-09-01' },
      });
      expect(row(await report(hid, MONTHLY, '2026-09-15'), cat)).toMatchObject({
        carries_to: { period_type: QUARTERLY, period_start: '2026-10-01' },
      });
    });

    it('carry-over on the seam: the response is the Q4 row', async () => {
      const { hid, cat } = await monthToQuarter(110);
      const quarterly = row(await report(hid, QUARTERLY, '2026-11-15'), cat);

      expect(
        await carry(hid, cat, [MONTHLY, '2026-09-01'], false),
      ).toMatchObject({
        limit_id: quarterly.limit_id,
        limit_amount: 300,
        carried_in: 0,
        carried_from: null,
      });
      expect(
        await carry(hid, cat, [MONTHLY, '2026-09-01'], true),
      ).toMatchObject({ limit_amount: 300, carried_in: -10 });
    });

    it('carry-over, quarter closed mid-quarter: falls back to the marked row', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, QUARTERLY, 300, '2026-10-05');
      await bill(hid, '2026-10-10', [[cat, 100]]);
      await upd(cat, MONTHLY, 100, '2026-11-15');

      expect(
        await carry(hid, cat, [QUARTERLY, '2026-10-01'], false),
      ).toMatchObject({
        limit_amount: 300,
        carry_over: false,
        carries_to: null,
      });
    });

    it('a version starting on end only stays out of the report', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-11-05');

      expect((await report(hid, MONTHLY, '2026-10-15')).categories).toEqual([]);
    });

    it('month → quarter carries savings', async () => {
      const { hid, cat } = await monthToQuarter(30);

      expect(
        row(await report(hid, QUARTERLY, '2026-11-15'), cat),
      ).toMatchObject({ carried_in: 70, limit: 370 });
    });

    it('quarter → month mid-quarter breaks', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, QUARTERLY, 300, '2026-10-05');
      await bill(hid, '2026-10-10', [[cat, 100]]);
      await upd(cat, MONTHLY, 100, '2026-11-15');

      expect(
        row(await report(hid, QUARTERLY, '2026-10-15'), cat).carries_to,
      ).toBeNull();
      expect(row(await report(hid, MONTHLY, '2026-11-15'), cat)).toMatchObject({
        carried_in: 0,
        carried_from: null,
      });
    });

    it('quarter → month on the first day of a quarter carries', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, QUARTERLY, 300, '2026-10-05');
      await bill(hid, '2026-10-10', [[cat, 100]]);
      await upd(cat, MONTHLY, 100, '2027-01-01');

      expect(row(await report(hid, MONTHLY, '2027-01-15'), cat)).toMatchObject({
        carried_in: 200,
        carried_from: { period_type: QUARTERLY, period_start: '2026-10-01' },
      });
      expect(
        row(await report(hid, QUARTERLY, '2026-10-15'), cat),
      ).toMatchObject({
        carries_to: { period_type: MONTHLY, period_start: '2027-01-01' },
      });
    });

    it('a stop on the seam', async () => {
      const { hid, cat } = await monthToQuarter(110);
      await stop(hid, cat, MONTHLY, '2026-09-01');

      expect(
        row(await report(hid, QUARTERLY, '2026-11-15'), cat),
      ).toMatchObject({ carried_in: 0, carried_from: null });
      expect(row(await report(hid, MONTHLY, '2026-09-15'), cat)).toMatchObject({
        carry_over: false,
        carries_to: { period_type: QUARTERLY, period_start: '2026-10-01' },
      });
    });

    it('year → month', async () => {
      const yearly = async (day: string): Promise<Setup> => {
        const hid = await household();
        const cat = await category(hid);
        await limit(cat, YEARLY, 1200, '2026-03-05');
        await bill(hid, '2026-03-10', [[cat, 200]]);
        await upd(cat, MONTHLY, 100, day);
        return { hid, cat };
      };

      const mid = await yearly('2026-11-15');
      expect(
        row(await report(mid.hid, MONTHLY, '2026-11-15'), mid.cat),
      ).toMatchObject({ carried_in: 0, carried_from: null });
      expect(
        row(await report(mid.hid, YEARLY, '2026-03-15'), mid.cat).carries_to,
      ).toBeNull();

      const seam = await yearly('2027-01-01');
      expect(
        row(await report(seam.hid, MONTHLY, '2027-01-15'), seam.cat),
      ).toMatchObject({
        carried_in: 1000,
        carried_from: { period_type: YEARLY, period_start: '2026-01-01' },
      });
    });

    it('month → year', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2025-12-05');
      await bill(hid, '2025-12-10', [[cat, 40]]);
      await upd(cat, YEARLY, 1200, '2026-11-15');

      expect(row(await report(hid, YEARLY, '2026-11-15'), cat)).toMatchObject({
        carried_in: 60,
        carried_from: { period_type: MONTHLY, period_start: '2025-12-01' },
      });
      expect((await report(hid, MONTHLY, '2026-06-15')).categories).toEqual([]);
    });

    it('seam with a USD line matches the spending breakdown', async () => {
      const hid = await household();
      const cat = await category(hid);
      const subs = [await subCategory(cat), await subCategory(cat)];
      await limit(cat, MONTHLY, 100, '2026-06-05');
      await bill(
        hid,
        '2026-06-01',
        [
          [cat, 10.01, subs[0]],
          [cat, 10.01, subs[1]],
        ],
        { currency: 'USD' },
      );
      await upd(cat, QUARTERLY, 300, '2026-11-15');
      await bill(
        hid,
        '2026-11-13',
        [
          [cat, 3.33, subs[0]],
          [cat, 3.33, subs[1]],
        ],
        { currency: 'USD' },
      );

      const q4 = row(await report(hid, QUARTERLY, '2026-11-15'), cat);
      const breakdown = await spending.getSpendingBreakdown(hid, {
        period: 'custom',
        from: '2026-10-01',
        to: '2026-12-31',
      });
      const inBreakdown = breakdown.in_household_currency.categories.find(
        (c) => c.id === cat,
      );

      expect(q4.spent).toBe(inBreakdown?.total);
      // June: 100 - 9.01 × 2; July to September: 300 unspent.
      expect(q4).toMatchObject({ carried_in: 381.98, carry_incomplete: false });
    });

    it('same-type amount change on end: carries_to is the next month', async () => {
      const hid = await household();
      const cat = await category(hid);
      await limit(cat, MONTHLY, 100, '2026-10-05');
      await upd(cat, MONTHLY, 150, '2026-11-15');

      expect(row(await report(hid, MONTHLY, '2026-10-15'), cat)).toMatchObject({
        limit_amount: 100,
        carries_to: { period_type: MONTHLY, period_start: '2026-11-01' },
      });
    });
  });

  // Which limit a line counts against (HAN-196): the report keeps lines whose
  // limit is a group out of category rows and out of other_spent.
  describe('the line rule (HAN-196)', () => {
    async function group(hid: string): Promise<string> {
      const id = randomUUID();
      await sql(
        'insert into category_groups (id, name, household_id) values (?, ?, ?)',
        [id, id, hid],
      );
      return id;
    }

    async function groupLimit(
      hid: string,
      groupId: string,
      [from, to]: [string, string | null],
    ): Promise<void> {
      await sql(
        `insert into category_limits (household_id, group_id, period_type, amount, currency, effective_from, effective_to)
         values (?, ?, 'MONTHLY', 400, 'EUR', ?, ?)`,
        [hid, groupId, from, to],
      );
    }

    const manual = (
      lineId: string | undefined,
      groupId: string,
    ): Promise<unknown> =>
      sql('update bill_sub_categories set group_id = ? where id = ?', [
        groupId,
        defined(lineId),
      ]);

    it('a line with a limited manual group leaves the row of its category', async () => {
      const hid = await household();
      const food = await category(hid);
      const pets = await group(hid);
      await groupLimit(hid, pets, ['2026-09-01', null]);
      await limit(food, MONTHLY, 100, '2026-11-01');
      const b = await bill(hid, '2026-11-10', [
        [food, 30],
        [food, 20],
      ]);
      await manual(b.lines[1], pets);

      const r = await report(hid, MONTHLY, '2026-11-15');
      expect(row(r, food).spent).toBe(30);
      expect(r.other_spent).toBe(0);
    });

    it('a line of a category in a limited group is not in other_spent', async () => {
      const hid = await household();
      const bread = await category(hid);
      const groceries = await group(hid);
      await sql('update categories set group_id = ? where id = ?', [
        groceries,
        bread,
      ]);
      await groupLimit(hid, groceries, ['2026-09-01', null]);
      await bill(hid, '2026-11-10', [
        [bread, 15],
        [null, 4],
      ]);

      const r = await report(hid, MONTHLY, '2026-11-15');
      expect(r.categories).toEqual([]);
      expect(r.other_spent).toBe(4);
    });

    it('rounds once per sub-category when its lines have different manual groups', async () => {
      // 0.08 MDL = 0.004 EUR a line: rounded together 0.008 → 0.01, rounded
      // apart 0.00 + 0.00.
      const hid = await household();
      const food = await category(hid);
      const pets = await group(hid);
      await limit(food, MONTHLY, 100, '2026-11-01');
      const b = await bill(
        hid,
        '2026-11-13',
        [
          [food, 0.08],
          [food, 0.08],
        ],
        { currency: 'MDL' },
      );
      await manual(b.lines[1], pets);

      expect(row(await report(hid, MONTHLY, '2026-11-15'), food).spent).toBe(
        0.01,
      );
    });

    it('a manual group without a limit keeps the line in its category', async () => {
      const hid = await household();
      const food = await category(hid);
      const pets = await group(hid);
      await limit(food, MONTHLY, 100, '2026-11-01');
      const b = await bill(hid, '2026-11-10', [[food, 25]]);
      await manual(b.lines[0], pets);

      expect(row(await report(hid, MONTHLY, '2026-11-15'), food).spent).toBe(
        25,
      );
    });

    it.each([
      { petsFrom: '2026-10-01', carried: 60 },
      { petsFrom: '2026-09-01', carried: 100 },
    ])(
      'a past chain period counts by the limits of that period (Pets from $petsFrom)',
      async ({ petsFrom, carried }) => {
        const hid = await household();
        const food = await category(hid);
        const pets = await group(hid);
        await limit(food, MONTHLY, 100, '2026-09-01');
        await groupLimit(hid, pets, [petsFrom, null]);
        const b = await bill(hid, '2026-09-10', [[food, 40]]);
        await manual(b.lines[0], pets);

        const r = await report(hid, MONTHLY, '2026-10-15');
        expect(row(r, food)).toMatchObject({ carried_in: carried, spent: 0 });
      },
    );

    describe('group rows (HAN-197)', () => {
      /** A group limit inserted past the service, so any start is allowed. */
      async function groupLimitOf(
        hid: string,
        groupId: string,
        opts: { from: string; type?: LimitPeriodType; currency?: string },
      ): Promise<void> {
        await sql(
          `insert into category_limits (household_id, group_id, period_type, amount, currency, effective_from)
           values (?, ?, ?, 400, ?, ?)`,
          [
            hid,
            groupId,
            opts.type ?? MONTHLY,
            opts.currency ?? 'EUR',
            opts.from,
          ],
        );
      }

      async function inGroup(hid: string, groupId: string): Promise<string> {
        const id = await category(hid);
        await sql('update categories set group_id = ? where id = ?', [
          groupId,
          id,
        ]);
        return id;
      }

      function groupRow(
        r: LimitReportDto,
        groupId: string,
      ): LimitReportGroupDto {
        const found = r.groups.find((g) => g.target.id === groupId);
        if (!found) throw new Error(`${groupId} is not in the report`);
        return found;
      }

      it('a group row: its categories, manual lines from other categories, group-only lines', async () => {
        const hid = await household();
        const groceries = await group(hid);
        const bread = await inGroup(hid, groceries);
        const milk = await inGroup(hid, groceries);
        const food = await category(hid);
        const free = await category(hid);
        await limit(food, MONTHLY, 100, '2026-11-01');
        await groupLimitOf(hid, groceries, { from: '2026-11-01' });
        const b = await bill(hid, '2026-11-10', [
          [bread, 10],
          [milk, 20],
          [food, 30],
          [food, 7],
          [null, 5],
          [free, 3],
        ]);
        await manual(b.lines[3], groceries);
        await manual(b.lines[4], groceries);

        const r = await report(hid, MONTHLY, '2026-11-15');
        const row = groupRow(r, groceries);
        expect(row).toMatchObject({
          target: { type: 'group', id: groceries, name: groceries },
          base_limit: 400,
          spent: 42,
          remaining: 358,
        });
        expect(row.categories.map((c) => [c.category_id, c.spent])).toEqual([
          [milk, 20],
          [bread, 10],
          [food, 7],
          [null, 5],
        ]);
        expect(r.categories.map((c) => [c.category_id, c.spent])).toEqual([
          [food, 30],
        ]);
        expect(r.other_spent).toBe(3);
        expect(r.total.spent).toBe(72);
        // Every line of the period counts once.
        expect(
          r.categories.reduce((s, c) => s + c.spent, 0) +
            r.groups.reduce((s, g) => s + g.spent, 0) +
            r.other_spent,
        ).toBe(75);
      });

      it('carries the group balance over three months', async () => {
        const hid = await household();
        const groceries = await group(hid);
        const bread = await inGroup(hid, groceries);
        await groupLimitOf(hid, groceries, { from: '2026-08-01' });
        await bill(hid, '2026-08-10', [[bread, 450]]);
        await bill(hid, '2026-09-10', [[bread, 300]]);
        await bill(hid, '2026-10-10', [[bread, 380]]);

        const row = groupRow(
          await report(hid, MONTHLY, '2026-11-15'),
          groceries,
        );
        expect(row).toMatchObject({
          carried_in: 70,
          limit: 470,
          spent: 0,
          carried_from: { period_type: MONTHLY, period_start: '2026-10-01' },
        });
      });

      it('a group without a limit leaves the report as it was', async () => {
        const hid = await household();
        const groceries = await group(hid);
        const food = await category(hid);
        const bread = await inGroup(hid, groceries);
        await limit(food, MONTHLY, 100, '2026-10-01');
        await bill(hid, '2026-10-10', [[food, 120]]);
        await bill(hid, '2026-11-10', [
          [food, 30],
          [bread, 9],
        ]);
        const grouped = await report(hid, MONTHLY, '2026-11-15');
        expect(grouped.groups).toEqual([]);

        await sql('update categories set group_id = null where id = ?', [
          bread,
        ]);
        expect(await report(hid, MONTHLY, '2026-11-15')).toEqual(grouped);
      });

      it('an archived category stays in the breakdown', async () => {
        const hid = await household();
        const groceries = await group(hid);
        const bread = await inGroup(hid, groceries);
        await groupLimitOf(hid, groceries, { from: '2026-11-01' });
        await bill(hid, '2026-11-10', [[bread, 10]]);
        await sql('update categories set deleted_at = now() where id = ?', [
          bread,
        ]);

        const row = groupRow(
          await report(hid, MONTHLY, '2026-11-15'),
          groceries,
        );
        expect(row.spent).toBe(10);
        expect(row.categories).toEqual([
          {
            category_id: bread,
            category_name: `Report ${bread.slice(0, 8)}`,
            category_archived: true,
            spent: 10,
            unconverted_lines: 0,
          },
        ]);
      });

      it('a group limit without a rate is listed but out of the total', async () => {
        const hid = await household();
        const groceries = await group(hid);
        const food = await category(hid);
        await limit(food, MONTHLY, 100, '2026-11-01');
        await groupLimitOf(hid, groceries, {
          from: '2026-11-01',
          currency: 'USD',
        });

        const r = await report(hid, MONTHLY, '2026-11-15');
        expect(groupRow(r, groceries)).toMatchObject({
          base_limit: null,
          limit: null,
          limit_amount: 400,
          limit_currency: 'USD',
        });
        expect(r.total.base_limit).toBe(100);
      });

      it('a group with only a quarterly limit has no monthly row, and its lines are not other', async () => {
        const hid = await household();
        const groceries = await group(hid);
        const bread = await inGroup(hid, groceries);
        await groupLimitOf(hid, groceries, {
          from: '2026-10-01',
          type: QUARTERLY,
        });
        await bill(hid, '2026-11-10', [[bread, 10]]);

        const r = await report(hid, MONTHLY, '2026-11-15');
        expect(r.groups).toEqual([]);
        expect(r.other_spent).toBe(0);
        expect(
          groupRow(await report(hid, QUARTERLY, '2026-11-15'), groceries),
        ).toMatchObject({ spent: 10 });
      });

      it('a deleted group is in no report, and its lines go back to other', async () => {
        const hid = await household();
        const groceries = await group(hid);
        const bread = await inGroup(hid, groceries);
        await groupLimitOf(hid, groceries, { from: '2026-09-01' });
        await bill(hid, '2026-10-10', [[bread, 10]]);
        // As deleting a group does (HAN-191): its categories leave it.
        await sql(
          'update category_groups set deleted_at = now() where id = ?',
          [groceries],
        );
        await sql('update categories set group_id = null where id = ?', [
          bread,
        ]);

        for (const day of ['2026-10-15', '2026-11-15']) {
          expect((await report(hid, MONTHLY, day)).groups).toEqual([]);
        }
        expect((await report(hid, MONTHLY, '2026-10-15')).other_spent).toBe(10);
      });

      describe('group carry-over', () => {
        const carryGroup = (
          hid: string,
          groupId: string,
          [type, periodStart]: [LimitPeriodType, string],
          carryOver: boolean,
        ): Promise<LimitReportGroupDto> =>
          reports.setGroupCarryOver(
            hid,
            userId,
            groupId,
            {
              period_type: type,
              period_start: periodStart,
              carry_over: carryOver,
            },
            NOW,
          );

        async function overspent(): Promise<{ hid: string; groups: string }> {
          const hid = await household();
          const groceries = await group(hid);
          const bread = await inGroup(hid, groceries);
          await groupLimitOf(hid, groceries, { from: '2026-09-01' });
          await bill(hid, '2026-09-10', [[bread, 450]]);
          return { hid, groups: groceries };
        }

        it('marks and unmarks, both idempotent; the answer is the next period row', async () => {
          const { hid, groups } = await overspent();
          const sep: [LimitPeriodType, string] = [MONTHLY, '2026-09-01'];

          for (let i = 0; i < 2; i++) {
            expect(await carryGroup(hid, groups, sep, false)).toMatchObject({
              target: { type: 'group', id: groups },
              carried_in: 0,
              limit: 400,
              carried_from: null,
            });
          }
          expect(
            groupRow(await report(hid, MONTHLY, '2026-09-15'), groups),
          ).toMatchObject({ carry_over: false });
          for (let i = 0; i < 2; i++) {
            expect(await carryGroup(hid, groups, sep, true)).toMatchObject({
              carried_in: -50,
              limit: 350,
            });
          }
        });

        it('an id in upper case marks the period and answers its row', async () => {
          const { hid, groups } = await overspent();
          expect(
            await carryGroup(
              hid,
              groups.toUpperCase(),
              [MONTHLY, '2026-09-01'],
              false,
            ),
          ).toMatchObject({ target: { id: groups }, limit: 400 });
          const food = await category(hid);
          await limit(food, MONTHLY, 100, '2026-09-05');
          expect(
            await carry(
              hid,
              food.toUpperCase(),
              [MONTHLY, '2026-09-01'],
              false,
            ),
          ).toMatchObject({ category_id: food });
        });

        it('400 for a future period', async () => {
          const { hid, groups } = await overspent();
          await expect(
            carryGroup(hid, groups, [MONTHLY, '2026-12-01'], false),
          ).rejects.toBeInstanceOf(BadRequestException);
        });

        it('404 for a deleted group', async () => {
          const { hid, groups } = await overspent();
          await sql(
            'update category_groups set deleted_at = now() where id = ?',
            [groups],
          );
          await expect(
            carryGroup(hid, groups, [MONTHLY, '2026-09-01'], false),
          ).rejects.toBeInstanceOf(NotFoundException);
        });

        it('404 for a group of another household', async () => {
          const { groups } = await overspent();
          const other = await household();
          await expect(
            carryGroup(other, groups, [MONTHLY, '2026-09-01'], false),
          ).rejects.toBeInstanceOf(NotFoundException);
        });

        it('404 without a limit of the type then', async () => {
          const { hid, groups } = await overspent();
          await expect(
            carryGroup(hid, groups, [QUARTERLY, '2026-07-01'], false),
          ).rejects.toBeInstanceOf(NotFoundException);
        });
      });

      it('unconverted lines of a group: in the row, the breakdown and the carry', async () => {
        const hid = await household();
        const groceries = await group(hid);
        const bread = await inGroup(hid, groceries);
        await groupLimitOf(hid, groceries, { from: '2026-10-01' });
        await bill(hid, '2026-10-10', [[bread, 10]], { currency: null });
        await bill(hid, '2026-11-10', [[bread, 4]], { currency: null });

        const row = groupRow(
          await report(hid, MONTHLY, '2026-11-15'),
          groceries,
        );
        expect(row).toMatchObject({
          carry_incomplete: true,
          unconverted_lines: 1,
          spent: 0,
        });
        expect(row.categories).toMatchObject([
          { category_id: bread, spent: 0, unconverted_lines: 1 },
        ]);
      });
    });

    it('a quarterly report counts a manual group limited in one month of the quarter', async () => {
      const hid = await household();
      const food = await category(hid);
      const pets = await group(hid);
      await limit(food, QUARTERLY, 300, '2026-10-01');
      await groupLimit(hid, pets, ['2026-11-01', '2026-12-01']);
      const b = await bill(hid, '2026-10-10', [
        [food, 50],
        [food, 20],
      ]);
      await manual(b.lines[0], pets);

      const r = await report(hid, QUARTERLY, '2026-10-15');
      expect(row(r, food).spent).toBe(20);
      expect(r.other_spent).toBe(0);
    });
  });
});
