import { randomUUID } from 'node:crypto';
import { MikroORM, EntityManager } from '@mikro-orm/core';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Test } from '@nestjs/testing';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Bill } from '../../entities/bill.entity';
import { BillSubCategory } from '../../entities/bill-sub-category.entity';
import { Category } from '../../entities/category.entity';
import { Household } from '../../entities/household.entity';
import { Market } from '../../entities/market.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { User } from '../../entities/user.entity';
import { BillStatus } from '../../types/bill-status.enum';
import { BillParseErrorCode } from '../../types/bill-parse-error.enum';
import { Currency } from '../../types/currency.enum';
import { MarketService } from '../market';
import { BillCrudService } from './bill-crud.service';
import { BillDashboardService } from './bill-dashboard.service';
import { BillDuplicatesService } from './bill-duplicates.service';
import { BillConversionService } from './household-conversion';
import { ExchangeRateService } from '../exchange-rate';
import { EXCHANGE_RATE_PROVIDER } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import type { ListBillsQueryDto } from './dto/list-bills-query.dto';
import type {
  BillDashboardQueryDto,
  DashboardCurrencySeriesDto,
} from './dto/bill-dashboard.dto';
import { defined } from '../../common/testing/defined';

// The raw SQL of the bill list and the dashboard, run against the real
// schema: filters, household scoping, drafts and soft deletes, aggregation.
describe('bill list and dashboard SQL (PostgreSQL)', () => {
  let orm: MikroORM;
  let crud: BillCrudService;
  let dashboard: BillDashboardService;
  let householdId: string;
  let mixedHouseholdId: string;
  let otherHouseholdId: string;
  let otherBillId: string;
  const ids: Record<'march5' | 'march20' | 'april2', string> = {
    march5: '',
    march20: '',
    april2: '',
  };

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [
        MikroOrmModule.forRoot({
          ...createMikroOrmConfig(),
          allowGlobalContext: true,
        }),
        MikroOrmModule.forFeature([Bill, Market, SubCategory]),
      ],
      providers: [
        BillCrudService,
        MarketService,
        BillDashboardService,
        BillConversionService,
        BillDuplicatesService,
        ExchangeRateService,
        { provide: EXCHANGE_RATE_PROVIDER, useValue: new StubProvider() },
      ],
    }).compile();
    orm = mod.get(MikroORM);
    crud = mod.get(BillCrudService);
    dashboard = mod.get(BillDashboardService);

    const em: EntityManager = orm.em.fork();
    const user = em.create(User, {
      first_name: 'Sql',
      email: 'bill-sql@example.com',
      password: 'x',
    } as never);
    const household = em.create(Household, {
      name: 'Sql',
      currency: Currency.EUR,
      created_by: user,
    } as never);
    const other = em.create(Household, {
      name: 'Sql other',
      currency: Currency.EUR,
      created_by: user,
    } as never);
    const lidl = em.create(Market, {
      name: 'Lidl',
      city: 'Berlin',
      household,
    } as never);
    const oneill = em.create(Market, {
      name: `O'Neill, "Best"`,
      household: other,
    } as never);
    const food = em.create(Category, { name: 'Food', household } as never);
    const home = em.create(Category, { name: 'Home', household } as never);
    const bread = em.create(SubCategory, {
      name: 'bread',
      category: food,
    } as never);
    const soap = em.create(SubCategory, {
      name: 'soap',
      category: home,
    } as never);

    const bill = (
      data: Record<string, unknown>,
      items: [SubCategory | null, number][] = [],
    ) => {
      const b = em.create(Bill, {
        household,
        created_by: user,
        status: BillStatus.CONFIRMED,
        currency: Currency.EUR,
        ...data,
      } as never);
      for (const [sub, amount] of items) {
        em.create(BillSubCategory, {
          bill: b,
          sub_category: sub,
          // As the bill service does: the sub-category's category.
          category: sub?.category ?? null,
          raw_name: 'item',
          product_count: 1,
          amount,
        } as never);
      }
      return b;
    };

    const march5 = bill(
      { bill_date: '2026-03-05', amount: 10.5, market: lidl },
      [
        [bread, 4.5],
        [soap, 6],
      ],
    );
    const march20 = bill(
      {
        bill_date: '2026-03-20',
        amount: 100,
        currency: Currency.USD,
        market_name_raw: 'Corner shop',
      },
      [
        [bread, 100],
        [null, 3],
      ],
    );
    const april2 = bill({
      bill_date: '2026-04-02',
      amount: 7,
      market: lidl,
    });
    // Never listed nor counted: a draft, a deleted bill, another household.
    bill(
      {
        bill_date: '2026-03-10',
        amount: 999,
        status: BillStatus.DRAFT,
      },
      [[bread, 999]],
    );
    bill(
      {
        bill_date: '2026-03-11',
        amount: 555,
        deleted_at: new Date(),
      },
      [[bread, 555]],
    );
    const otherBill = bill(
      {
        bill_date: '2026-03-12',
        amount: 777,
        household: other,
        market: oneill,
      },
      [[bread, 777]],
    );

    // A household mixing MDL, EUR and bills without a currency on one day.
    const mixed = em.create(Household, {
      name: 'Sql mixed',
      currency: Currency.EUR,
      created_by: user,
    } as never);
    const may10 = { bill_date: '2026-05-10', household: mixed };
    bill({ ...may10, amount: 200, currency: Currency.MDL }, [
      [bread, 150],
      [soap, 50],
    ]);
    bill({ ...may10, amount: 20, currency: Currency.EUR }, [[soap, 20]]);
    bill({ ...may10, amount: 30, currency: null }, [[bread, 30]]);

    await em.flush();
    householdId = household.id;
    mixedHouseholdId = mixed.id;
    otherHouseholdId = other.id;
    otherBillId = otherBill.id;
    ids.march5 = march5.id;
    ids.march20 = march20.id;
    ids.april2 = april2.id;
  });

  afterAll(async () => {
    await orm.close(true);
  });

  describe('listBills', () => {
    const list = (filters: ListBillsQueryDto = {}) =>
      crud.listBills(householdId, filters);

    it('lists confirmed, not deleted bills of the household, newest first', async () => {
      const { data, meta } = await list();

      expect(data.map((b) => b.id)).toEqual([
        ids.april2,
        ids.march20,
        ids.march5,
      ]);
      expect(meta).toEqual({ total: 3, page: 1, limit: 20, total_pages: 1 });

      const march5 = data[2];
      expect(march5?.total_amount).toBe(10.5);
      expect(march5?.currency).toBe(Currency.EUR);
      expect(march5?.market).toEqual({
        id: expect.any(String) as string,
        name: 'Lidl',
        city: 'Berlin',
      });
      expect(defined(data[1]).market).toBeUndefined();
    });

    it('filters by an inclusive date range', async () => {
      const { data } = await list({
        date_from: '2026-03-05',
        date_to: '2026-03-20',
      });
      expect(data.map((b) => b.id)).toEqual([ids.march20, ids.march5]);
    });

    it('filters by market name', async () => {
      const { data } = await list({ market_names: ['Lidl'] });
      expect(data.map((b) => b.id)).toEqual([ids.april2, ids.march5]);
    });

    it('filters by several market names', async () => {
      const { data, meta } = await list({ market_names: ['Lidl', 'Kaufland'] });
      expect(data.map((b) => b.id)).toEqual([ids.april2, ids.march5]);
      expect(meta.total).toBe(2);
    });

    it('ignores case in market names', async () => {
      const { data, meta } = await list({ market_names: ['LIDL', 'lidl'] });
      expect(data.map((b) => b.id)).toEqual([ids.april2, ids.march5]);
      expect(meta.total).toBe(2);
    });

    it('takes quotes and commas in a market name', async () => {
      const { data } = await crud.listBills(otherHouseholdId, {
        market_names: ['Nobody', `O'Neill, "Best"`],
      });
      expect(data.map((b) => b.id)).toEqual([otherBillId]);
    });

    it('filters by currency', async () => {
      const { data } = await list({ currency: Currency.USD });
      expect(data.map((b) => b.id)).toEqual([ids.march20]);
    });

    it('filters by amount bounds', async () => {
      const { data } = await list({ amount_range: ['gt_10', 'lt_100'] });
      expect(data.map((b) => b.id)).toEqual([ids.march5]);
    });

    it('paginates, counting all matching rows', async () => {
      const { data, meta } = await list({ page: 2, limit: 2 });
      expect(data.map((b) => b.id)).toEqual([ids.march5]);
      expect(meta).toEqual({ total: 3, page: 2, limit: 2, total_pages: 2 });
    });
  });

  describe('getDashboard', () => {
    const get = (query: BillDashboardQueryDto, hid = householdId) =>
      dashboard.getDashboard(hid, query);
    const nonZero = (s: DashboardCurrencySeriesDto) =>
      s.period_totals.filter((p) => p.total !== 0);

    it('totals a month by day and currency, with its bills and category shares', async () => {
      const res = await get({ type: 'month', year: 2026, month: 3 });

      expect(res.by_currency.map((s) => s.currency)).toEqual([
        Currency.EUR,
        Currency.USD,
      ]);
      const eur = defined(res.by_currency[0]);
      const usd = defined(res.by_currency[1]);
      expect(eur.period_totals).toHaveLength(31);
      expect(usd.period_totals).toHaveLength(31);
      expect(nonZero(eur)).toEqual([{ period: '2026-03-05', total: 10.5 }]);
      expect(nonZero(usd)).toEqual([{ period: '2026-03-20', total: 100 }]);

      expect(res.bills).toEqual([
        {
          id: ids.march20,
          bill_date: '2026-03-20',
          total_amount: 100,
          // USD → EUR at the default stub rates (18.0365 / 20.0954).
          household_amount: 89.75,
          currency: Currency.USD,
          market_name: 'Corner shop',
          items_count: 2,
        },
        {
          id: ids.march5,
          bill_date: '2026-03-05',
          total_amount: 10.5,
          household_amount: 10.5,
          currency: Currency.EUR,
          market_name: 'Lidl',
          items_count: 2,
        },
      ]);

      // Shares are computed within a currency; uncategorised items
      // (sub_category NULL) are left out of them.
      expect(eur.category_stats).toEqual([
        {
          category_id: expect.any(String) as string,
          category_name: 'Home',
          total_amount: 6,
          percentage: 57.14,
        },
        {
          category_id: expect.any(String) as string,
          category_name: 'Food',
          total_amount: 4.5,
          percentage: 42.86,
        },
      ]);
      expect(usd.category_stats).toEqual([
        {
          category_id: expect.any(String) as string,
          category_name: 'Food',
          total_amount: 100,
          percentage: 100,
        },
      ]);
    });

    it('totals a quarter by month and currency', async () => {
      const res = await get({ type: 'quarter', year: 2026, quarter: 1 });
      expect(res.by_currency.map((s) => [s.currency, s.period_totals])).toEqual(
        [
          [
            Currency.EUR,
            [
              { period: '2026-01', total: 0 },
              { period: '2026-02', total: 0 },
              { period: '2026-03', total: 10.5 },
            ],
          ],
          [
            Currency.USD,
            [
              { period: '2026-01', total: 0 },
              { period: '2026-02', total: 0 },
              { period: '2026-03', total: 100 },
            ],
          ],
        ],
      );
    });

    it('totals a year by month and currency', async () => {
      const res = await get({ type: 'year', year: 2026 });
      const eur = defined(res.by_currency[0]);
      const usd = defined(res.by_currency[1]);
      expect(eur.period_totals).toHaveLength(12);
      expect(nonZero(eur)).toEqual([
        { period: '2026-03', total: 10.5 },
        { period: '2026-04', total: 7 },
      ]);
      expect(nonZero(usd)).toEqual([{ period: '2026-03', total: 100 }]);
      expect(res.bills.map((b) => b.id)).toEqual([
        ids.april2,
        ids.march20,
        ids.march5,
      ]);
    });

    it('never mixes currencies; bills without a currency form a null series, last', async () => {
      const res = await get(
        { type: 'month', year: 2026, month: 5 },
        mixedHouseholdId,
      );

      expect(res.by_currency.map((s) => s.currency)).toEqual([
        Currency.EUR,
        Currency.MDL,
        null,
      ]);
      const eur = defined(res.by_currency[0]);
      const mdl = defined(res.by_currency[1]);
      const none = defined(res.by_currency[2]);

      expect(nonZero(eur)).toEqual([{ period: '2026-05-10', total: 20 }]);
      expect(nonZero(mdl)).toEqual([{ period: '2026-05-10', total: 200 }]);
      expect(nonZero(none)).toEqual([{ period: '2026-05-10', total: 30 }]);

      const shares = (s: DashboardCurrencySeriesDto) =>
        s.category_stats.map((c) => [
          c.category_name,
          c.total_amount,
          c.percentage,
        ]);
      expect(shares(eur)).toEqual([['Home', 20, 100]]);
      expect(shares(mdl)).toEqual([
        ['Food', 150, 75],
        ['Home', 50, 25],
      ]);
      expect(shares(none)).toEqual([['Food', 30, 100]]);

      expect(res.bills.map((b) => b.currency)).toHaveLength(3);
      expect(res.bills.map((b) => b.currency)).toEqual(
        expect.arrayContaining([Currency.EUR, Currency.MDL, null]),
      );
    });

    it('returns no series for a period without bills', async () => {
      const res = await get({ type: 'month', year: 2025, month: 2 });
      expect(res.by_currency).toEqual([]);
      expect(res.bills).toEqual([]);
    });
  });
  describe('listDrafts', () => {
    let draftHouseholdId: string;
    let draftId: string;
    let failedId: string;

    beforeAll(async () => {
      const em: EntityManager = orm.em.fork();
      const user = em.create(User, {
        first_name: 'Drafts',
        email: `bill-sql-drafts-${randomUUID()}@example.com`,
        password: 'x',
      } as never);
      const household = em.create(Household, {
        name: 'Sql drafts',
        currency: Currency.EUR,
        created_by: user,
      } as never);
      const base = { household, created_by: user, bill_date: '2026-06-01' };
      const draft = em.create(Bill, {
        ...base,
        status: BillStatus.DRAFT,
        amount: 5,
      } as never);
      const failed = em.create(Bill, {
        ...base,
        status: BillStatus.FAILED,
        amount: 0,
        parse_error_code: BillParseErrorCode.AI_FAILED,
        parse_error_message: 'Model unavailable',
      } as never);
      await em.flush();
      draftHouseholdId = household.id;
      draftId = draft.id;
      failedId = failed.id;
    });

    it('lists only drafts by default', async () => {
      const { data } = await crud.listDrafts(draftHouseholdId, {});
      expect(data.map((b) => b.id)).toEqual([draftId]);
    });

    it('lists only failed bills with their error for status failed', async () => {
      const { data, meta } = await crud.listDrafts(draftHouseholdId, {
        status: 'failed',
      });
      expect(data.map((b) => b.id)).toEqual([failedId]);
      expect(data[0]).toMatchObject({
        status: BillStatus.FAILED,
        parse_error_code: BillParseErrorCode.AI_FAILED,
        parse_error_message: 'Model unavailable',
      });
      expect(meta.total).toBe(1);
    });
  });
});
