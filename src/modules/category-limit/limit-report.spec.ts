import { Currency } from '../../types/currency.enum';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import {
  buildLimitReport,
  CarryStop,
  chainPeriods,
  LimitReportCategory,
  LimitReportInput,
  nextPeriod,
  ReportVersion,
  SpentRow,
} from './limit-report';

const { MONTHLY, QUARTERLY, YEARLY } = LimitPeriodType;
const START = '2026-10-01';
const END = '2026-11-01';

/* eslint-disable max-params -- fixture signature set by the HAN-157 plan; the type defaults to monthly */
const version = (
  id: string,
  category_id: string,
  amount: string,
  [effective_from, effective_to]: [string, string | null],
  period_type: LimitPeriodType = LimitPeriodType.MONTHLY,
): ReportVersion => ({
  id,
  target: { type: 'category', id: category_id },
  amount,
  currency: Currency.EUR,
  effective_from,
  effective_to,
  period_type,
});
/* eslint-enable max-params -- only the fixture above needs five */

const FOOD = version('v-food', 'food', '100', ['2026-01-01', null]);
const stop = (
  category_id: string,
  period_start: string,
  period_type: LimitPeriodType = LimitPeriodType.MONTHLY,
): CarryStop => ({
  target: { type: 'category', id: category_id },
  period_start,
  period_type,
});

const starts = (
  chain: { period_start: string }[] | undefined,
): string[] | undefined => chain?.map((p) => p.period_start);

const months = (from: number, to: number): string[] =>
  Array.from(
    { length: to - from + 1 },
    (_, i) => `2026-${String(from + i).padStart(2, '0')}-01`,
  );

describe('chainPeriods', () => {
  it('runs back to the first period of the version', () => {
    const chains = chainPeriods(MONTHLY, START, [FOOD], []);
    expect(starts(chains.get('category:food'))).toEqual(months(1, 10));
    expect(chains.get('category:food')?.every((p) => p.version === FOOD)).toBe(
      true,
    );
  });

  it('starts after the latest stop', () => {
    const chains = chainPeriods(
      MONTHLY,
      START,
      [FOOD],
      [stop('food', '2026-03-01'), stop('food', '2026-07-01')],
    );
    expect(starts(chains.get('category:food'))).toEqual(months(8, 10));
  });

  it('ignores a stop on the report period itself', () => {
    const chains = chainPeriods(MONTHLY, START, [FOOD], [stop('food', START)]);
    expect(starts(chains.get('category:food'))).toEqual(months(1, 10));
  });

  it('keeps the chain across an amount change', () => {
    const a = version('a', 'food', '100', ['2026-01-01', '2026-06-01']);
    const b = version('b', 'food', '150', ['2026-06-01', null]);
    const chain = chainPeriods(MONTHLY, START, [a, b], []).get('category:food');
    expect(starts(chain)).toEqual(months(1, 10));
    expect(chain?.[4]?.version).toBe(a);
    expect(chain?.[5]?.version).toBe(b);
  });

  it('breaks on a period without a version', () => {
    const a = version('a', 'food', '100', ['2026-01-01', '2026-04-01']);
    const b = version('b', 'food', '100', ['2026-05-01', null]);
    const chains = chainPeriods(MONTHLY, START, [a, b], []);
    expect(starts(chains.get('category:food'))).toEqual(months(5, 10));
  });

  it('omits a category with no version in the period', () => {
    const closed = version('a', 'food', '100', ['2026-01-01', START]);
    expect(
      chainPeriods(MONTHLY, START, [closed], []).has('category:food'),
    ).toBe(false);
  });

  it('ignores a stop outside the chain', () => {
    const chains = chainPeriods(
      MONTHLY,
      START,
      [FOOD],
      [stop('food', '2025-12-01')],
    );
    expect(starts(chains.get('category:food'))).toEqual(months(1, 10));
  });

  it('keeps categories apart', () => {
    const rent = version('r', 'rent', '500', ['2026-09-01', null]);
    const chains = chainPeriods(
      MONTHLY,
      START,
      [FOOD, rent],
      [stop('rent', '2026-05-01')],
    );
    expect(starts(chains.get('category:food'))).toEqual(months(1, 10));
    expect(starts(chains.get('category:rent'))).toEqual(months(9, 10));
  });

  it('keeps a category and a group with the same id apart', () => {
    const asCategory = version('c', 'x', '100', ['2026-09-01', null]);
    const asGroup: ReportVersion = {
      ...version('g', 'x', '400', ['2026-07-01', null]),
      target: { type: 'group', id: 'x' },
    };
    const chains = chainPeriods(MONTHLY, START, [asCategory, asGroup], []);
    expect(starts(chains.get('category:x'))).toEqual(months(9, 10));
    expect(starts(chains.get('group:x'))).toEqual(months(7, 10));
  });

  it('handles quarters and half-years', () => {
    const q = version('q', 'food', '300', ['2026-01-01', null], QUARTERLY);
    expect(
      starts(chainPeriods(QUARTERLY, START, [q], []).get('category:food')),
    ).toEqual(['2026-01-01', '2026-04-01', '2026-07-01', '2026-10-01']);
    const h = version(
      'h',
      'food',
      '600',
      ['2025-07-01', null],
      LimitPeriodType.SEMI_ANNUAL,
    );
    expect(
      starts(
        chainPeriods(LimitPeriodType.SEMI_ANNUAL, '2026-07-01', [h], []).get(
          'category:food',
        ),
      ),
    ).toEqual(['2025-07-01', '2026-01-01', '2026-07-01']);
  });

  it('runs a monthly chain across a year boundary', () => {
    const v = version('v', 'food', '100', ['2025-11-01', null]);
    expect(
      starts(chainPeriods(MONTHLY, '2026-02-01', [v], []).get('category:food')),
    ).toEqual(['2025-11-01', '2025-12-01', '2026-01-01', '2026-02-01']);
  });

  it('handles years', () => {
    const y = version('y', 'food', '1200', ['2024-01-01', null], YEARLY);
    expect(
      starts(chainPeriods(YEARLY, '2026-01-01', [y], []).get('category:food')),
    ).toEqual(['2024-01-01', '2025-01-01', '2026-01-01']);
  });
});

/** The target of a line counting against the category; null = "other". */
const categoryTarget = (category_id: string | null): SpentRow['target'] =>
  category_id === null ? null : { type: 'category', id: category_id };

describe('buildLimitReport', () => {
  const spent = (
    month: number,
    total: string,
    category_id: string | null = 'food',
    unconverted_lines = 0,
  ): SpentRow => ({
    target: categoryTarget(category_id),
    category_id,
    category_name: null,
    category_archived: false,
    bucket: `2026-${String(month).padStart(2, '0')}-01`,
    period_type: MONTHLY,
    total,
    unconverted_lines,
  });

  /** Food spends exactly its limit in every earlier month the rows skip. */
  const withHistory = (rows: SpentRow[]): SpentRow[] => {
    const named = new Set(
      rows.filter((r) => r.target?.id === 'food').map((r) => r.bucket),
    );
    const balanced = months(1, 9)
      .filter((m) => !named.has(m))
      .map((m) => ({ ...spent(1, '100'), bucket: m }));
    return [...balanced, ...rows];
  };

  const input = (over: Partial<LimitReportInput> = {}): LimitReportInput => {
    const versions = over.chains ? [] : [FOOD];
    const stops = over.stops ?? [];
    const baseLimits = new Map<string, string | null>(
      months(1, 10).map((m) => [`v-food|${m}`, '100']),
    );
    return {
      type: MONTHLY,
      start: START,
      end: END,
      currency: Currency.EUR,
      chains: chainPeriods(MONTHLY, START, versions, stops),
      versions,
      targets: new Map([
        [
          'category:food',
          {
            target: { type: 'category', id: 'food' },
            name: 'Food',
            archived: false,
          },
        ],
      ]),
      baseLimits,
      stops,
      unconverted: [],
      ...over,
      spent: withHistory(over.spent ?? []),
    };
  };

  const food = (
    over: Partial<LimitReportInput> = {},
  ): LimitReportCategory | undefined =>
    buildLimitReport(input(over)).categories[0];

  it('reports a fresh period', () => {
    const report = buildLimitReport(input({ spent: [spent(10, '30')] }));
    expect(report).toEqual({
      period_type: MONTHLY,
      start: START,
      end: END,
      currency: Currency.EUR,
      categories: [
        {
          category_id: 'food',
          category_name: 'Food',
          category_archived: false,
          target: { type: 'category', id: 'food', name: 'Food' },
          limit_id: 'v-food',
          limit_amount: 100,
          limit_currency: Currency.EUR,
          base_limit: 100,
          carried_in: 0,
          limit: 100,
          spent: 30,
          remaining: 70,
          percent: 30,
          carry_over: true,
          carry_incomplete: false,
          unconverted_lines: 0,
          carries_to: { period_type: MONTHLY, period_start: END },
          carried_from: { period_type: MONTHLY, period_start: '2026-09-01' },
        },
      ],
      total: {
        base_limit: 100,
        carried_in: 0,
        limit: 100,
        spent: 30,
        remaining: 70,
        percent: 30,
      },
      other_spent: 0,
      unconverted: [],
    });
  });

  it('carries a debt into the next period', () => {
    const row = food({ spent: [spent(9, '110')] });
    expect(row).toMatchObject({ carried_in: -10, limit: 90, remaining: 90 });
  });

  it('carries a surplus', () => {
    const row = food({ spent: [spent(9, '80')] });
    expect(row).toMatchObject({ carried_in: 20, limit: 120 });
  });

  it('accumulates over periods', () => {
    // Aug 110 → Sep limit 90; Sep 105 → Oct carried_in 90 - 105 = -15.
    const row = food({ spent: [spent(8, '110'), spent(9, '105')] });
    expect(row).toMatchObject({ carried_in: -15, limit: 85 });
  });

  it('stops carrying after a marked period', () => {
    const stops = [stop('food', '2026-09-01')];
    const row = food({ stops, spent: [spent(9, '110')] });
    expect(row).toMatchObject({
      carried_in: 0,
      limit: 100,
      carry_over: true,
      carried_from: null,
    });
  });

  it('marks the report period as not carried over', () => {
    const row = food({ stops: [stop('food', START)] });
    expect(row?.carry_over).toBe(false);
    expect(row?.carries_to).toEqual({
      period_type: MONTHLY,
      period_start: END,
    });
  });

  it('debt larger than the limit', () => {
    const row = food({ spent: [spent(9, '250'), spent(10, '5')] });
    expect(row).toMatchObject({
      carried_in: -150,
      limit: -50,
      remaining: -55,
      percent: null,
    });
  });

  it('percent above 100 and below 0', () => {
    expect(food({ spent: [spent(10, '150')] })?.percent).toBe(150);
    expect(food({ spent: [spent(10, '-5')] })?.percent).toBe(-5);
    expect(food({ spent: [spent(10, '33.33')] })?.percent).toBe(33.33);
  });

  it('restarts after an unconvertible base limit', () => {
    const base = input().baseLimits;
    base.set('v-food|2026-09-01', null);
    const report = buildLimitReport(
      input({ baseLimits: base, spent: [spent(8, '150'), spent(9, '50')] }),
    );
    expect(report.categories[0]).toMatchObject({
      carried_in: 0,
      limit: 100,
      carry_incomplete: true,
    });
  });

  it('carries again after a period with an unconvertible base limit', () => {
    const base = input().baseLimits;
    base.set('v-food|2026-08-01', null);
    const row = food({ baseLimits: base, spent: [spent(9, '80')] });
    expect(row).toMatchObject({
      carried_in: 20,
      limit: 120,
      carry_incomplete: true,
    });
  });

  it('folds a monthly chain across a year boundary', () => {
    const v = version('v', 'food', '100', ['2025-11-01', null]);
    const start = '2026-02-01';
    const report = buildLimitReport({
      ...input(),
      start,
      end: '2026-03-01',
      chains: chainPeriods(MONTHLY, start, [v], []),
      baseLimits: new Map(
        ['2025-11-01', '2025-12-01', '2026-01-01', start].map((m) => [
          `v|${m}`,
          '100',
        ]),
      ),
      // Nov 90 → Dec 110 - 120 = -10 → Jan 90 - 70 = 20 → Feb 120.
      spent: [
        { ...spent(1, '90'), bucket: '2025-11-01' },
        { ...spent(1, '120'), bucket: '2025-12-01' },
        spent(1, '70'),
      ],
    });
    expect(report.categories[0]).toMatchObject({
      carried_in: 20,
      limit: 120,
      carry_incomplete: false,
    });
  });

  it('reports an unconvertible base limit in the period', () => {
    const base = input().baseLimits;
    base.set(`v-food|${START}`, null);
    const report = buildLimitReport(
      input({ baseLimits: base, spent: [spent(10, '40')] }),
    );
    expect(report.categories[0]).toMatchObject({
      base_limit: null,
      limit: null,
      remaining: null,
      percent: null,
      spent: 40,
    });
    expect(report.total).toEqual({
      base_limit: 0,
      carried_in: 0,
      limit: 0,
      spent: 0,
      remaining: 0,
      percent: null,
    });
  });

  it('flags unconverted lines in an earlier period', () => {
    const row = food({ spent: [spent(8, '10', 'food', 1)] });
    expect(row?.carry_incomplete).toBe(true);
    expect(row?.unconverted_lines).toBe(0);
  });

  it('reports unconverted lines of the period without flagging the carry', () => {
    const row = food({ spent: [spent(10, '10', 'food', 2)] });
    expect(row).toMatchObject({
      carry_incomplete: false,
      unconverted_lines: 2,
    });
  });

  it('sums several rows per category and period', () => {
    const row = food({
      spent: [spent(9, '60', 'food', 1), spent(9, '30'), spent(10, '7')],
    });
    expect(row).toMatchObject({ carried_in: 10, spent: 7 });
  });

  it('counts other spending', () => {
    const report = buildLimitReport(
      input({
        spent: [
          spent(10, '12', null),
          spent(10, '8', null),
          spent(10, '50', 'travel'),
          spent(9, '99', null),
        ],
      }),
    );
    expect(report.other_spent).toBe(20);
    expect(report.categories.map((c) => c.category_id)).toEqual(['food']);
  });

  it('a spent row with a group target counts neither in a category nor in other_spent', () => {
    const report = buildLimitReport(
      input({
        spent: [
          spent(10, '20'),
          { ...spent(10, '15'), target: { type: 'group', id: 'food' } },
        ],
      }),
    );
    expect(report.categories[0]?.spent).toBe(20);
    expect(report.other_spent).toBe(0);
  });

  it('totals only convertible limits', () => {
    const rent = version('v-rent', 'rent', '500', ['2026-10-01', null]);
    rent.currency = Currency.USD;
    const base = input().baseLimits;
    base.set(`v-rent|${START}`, null);
    const report = buildLimitReport(
      input({
        chains: chainPeriods(MONTHLY, START, [FOOD, rent], []),
        targets: new Map([
          [
            'category:food',
            {
              target: { type: 'category', id: 'food' },
              name: 'Food',
              archived: false,
            },
          ],
          [
            'category:rent',
            {
              target: { type: 'category', id: 'rent' },
              name: 'Rent',
              archived: true,
            },
          ],
        ]),
        baseLimits: base,
        spent: [spent(9, '90'), spent(10, '20'), spent(10, '300', 'rent')],
      }),
    );
    expect(report.categories[1]).toMatchObject({
      category_archived: true,
      limit_amount: 500,
      limit_currency: Currency.USD,
      base_limit: null,
      spent: 300,
    });
    expect(report.total).toEqual({
      base_limit: 100,
      carried_in: 10,
      limit: 110,
      spent: 20,
      remaining: 90,
      percent: 18.18,
    });
  });

  it('rounds in cents', () => {
    const row = food({ spent: [spent(10, '0.1'), spent(10, '0.2')] });
    expect(row?.spent).toBe(0.3);
    expect(row?.remaining).toBe(99.7);
  });

  it('empty report', () => {
    const report = buildLimitReport(
      input({ chains: new Map(), spent: [spent(10, '5', null)] }),
    );
    expect(report.categories).toEqual([]);
    expect(report.total).toEqual({
      base_limit: 0,
      carried_in: 0,
      limit: 0,
      spent: 0,
      remaining: 0,
      percent: null,
    });
    expect(report.other_spent).toBe(5);
  });

  it('passes unconverted bills through', () => {
    const unconverted = [{ currency: Currency.USD, bill_count: 1, amount: 9 }];
    expect(buildLimitReport(input({ unconverted })).unconverted).toBe(
      unconverted,
    );
  });

  it('sorts by name then id', () => {
    const versions = ['c', 'a', 'b'].map((id) =>
      version(`v-${id}`, id, '10', [START, null]),
    );
    const report = buildLimitReport(
      input({
        chains: chainPeriods(MONTHLY, START, versions, []),
        targets: new Map([
          [
            'category:c',
            {
              target: { type: 'category', id: 'c' },
              name: 'Alpha',
              archived: false,
            },
          ],
          [
            'category:a',
            {
              target: { type: 'category', id: 'a' },
              name: 'Beta',
              archived: false,
            },
          ],
          [
            'category:b',
            {
              target: { type: 'category', id: 'b' },
              name: 'Alpha',
              archived: false,
            },
          ],
        ]),
        baseLimits: new Map(versions.map((x) => [`${x.id}|${START}`, '10'])),
      }),
    );
    expect(report.categories.map((c) => c.category_id)).toEqual([
      'b',
      'c',
      'a',
    ]);
  });
});

const M_TO_Q = version('v-m', 'food', '100', ['2026-01-01', '2026-10-01']);
const Q_FROM_OCT = version(
  'v-q',
  'food',
  '300',
  ['2026-10-01', null],
  QUARTERLY,
);

describe('chainPeriods across types', () => {
  const m = M_TO_Q;
  const q = Q_FROM_OCT;

  it('month → quarter: carries the months into the quarter', () => {
    const chain = chainPeriods(QUARTERLY, '2026-10-01', [m, q], []).get(
      'category:food',
    );
    expect(starts(chain)).toEqual([...months(1, 9), '2026-10-01']);
    expect(chain?.map((p) => p.version.id)).toEqual([
      ...Array<string>(9).fill('v-m'),
      'v-q',
    ]);
  });

  it('quarter → month mid-quarter: overlap breaks the chain', () => {
    const q1 = version(
      'v-q',
      'food',
      '300',
      ['2026-01-01', '2026-11-01'],
      QUARTERLY,
    );
    const m1 = version('v-m', 'food', '100', ['2026-11-01', null]);
    expect(
      starts(
        chainPeriods(MONTHLY, '2026-11-01', [q1, m1], []).get('category:food'),
      ),
    ).toEqual(['2026-11-01']);
    expect(
      starts(
        chainPeriods(QUARTERLY, '2026-10-01', [q1, m1], []).get(
          'category:food',
        ),
      ),
    ).toEqual(['2026-01-01', '2026-04-01', '2026-07-01', '2026-10-01']);
  });

  it('quarter → month on the first day of a quarter: carries', () => {
    const q1 = version(
      'v-q',
      'food',
      '300',
      ['2026-01-01', '2027-01-01'],
      QUARTERLY,
    );
    const m1 = version('v-m', 'food', '100', ['2027-01-01', null]);
    expect(
      starts(
        chainPeriods(MONTHLY, '2027-02-01', [q1, m1], []).get('category:food'),
      ),
    ).toEqual([
      '2026-01-01',
      '2026-04-01',
      '2026-07-01',
      '2026-10-01',
      '2027-01-01',
      '2027-02-01',
    ]);
  });

  it('runs through several type changes', () => {
    const m1 = version('v-m', 'food', '100', ['2026-01-01', '2026-04-01']);
    const q1 = version(
      'v-q',
      'food',
      '300',
      ['2026-04-01', '2027-01-01'],
      QUARTERLY,
    );
    const y1 = version('v-y', 'food', '1200', ['2027-01-01', null], YEARLY);
    expect(
      starts(
        chainPeriods(YEARLY, '2027-01-01', [m1, q1, y1], []).get(
          'category:food',
        ),
      ),
    ).toEqual([
      '2026-01-01',
      '2026-02-01',
      '2026-03-01',
      '2026-04-01',
      '2026-07-01',
      '2026-10-01',
      '2027-01-01',
    ]);
  });

  it('a stop on the last period of the old type starts the new chain afresh', () => {
    expect(
      starts(
        chainPeriods(
          QUARTERLY,
          '2026-10-01',
          [m, q],
          [stop('food', '2026-09-01')],
        ).get('category:food'),
      ),
    ).toEqual(['2026-10-01']);
  });

  it('ignores a stop of another type on the same day', () => {
    expect(
      starts(
        chainPeriods(
          QUARTERLY,
          '2026-10-01',
          [m, q],
          [stop('food', '2026-07-01', QUARTERLY)],
        ).get('category:food'),
      ),
    ).toEqual([...months(1, 9), '2026-10-01']);
  });

  it('omits a version starting on end', () => {
    // Monthly report of September: the quarterly version from 10-01 is read but starts no chain.
    expect(
      starts(
        chainPeriods(MONTHLY, '2026-09-01', [m, q], []).get('category:food'),
      ),
    ).toEqual(months(1, 9));
    expect(
      chainPeriods(QUARTERLY, '2026-07-01', [m, q], []).has('category:food'),
    ).toBe(false);
  });
});

describe('nextPeriod', () => {
  it('last month before a quarter → the quarter', () => {
    expect(
      nextPeriod({ period_start: '2026-09-01', version: M_TO_Q }, [
        M_TO_Q,
        Q_FROM_OCT,
      ]),
    ).toEqual({ period_type: QUARTERLY, period_start: '2026-10-01' });
  });

  it('quarter closed mid-period → null', () => {
    const q1 = version(
      'v-q',
      'food',
      '300',
      ['2026-01-01', '2026-11-01'],
      QUARTERLY,
    );
    const m1 = version('v-m', 'food', '100', ['2026-11-01', null]);
    expect(
      nextPeriod({ period_start: '2026-10-01', version: q1 }, [q1, m1]),
    ).toBeNull();
  });

  it('quarter closed on its end → the month', () => {
    const q1 = version(
      'v-q',
      'food',
      '300',
      ['2026-01-01', '2027-01-01'],
      QUARTERLY,
    );
    const m1 = version('v-m', 'food', '100', ['2027-01-01', null]);
    expect(
      nextPeriod({ period_start: '2026-10-01', version: q1 }, [q1, m1]),
    ).toEqual({ period_type: MONTHLY, period_start: '2027-01-01' });
  });

  it('open version → next period of its type', () => {
    expect(
      nextPeriod({ period_start: '2026-10-01', version: FOOD }, [FOOD]),
    ).toEqual({ period_type: MONTHLY, period_start: '2026-11-01' });
  });

  it('removed limit → null', () => {
    const v = version('v', 'food', '100', ['2026-01-01', '2026-11-01']);
    expect(
      nextPeriod({ period_start: '2026-10-01', version: v }, [v]),
    ).toBeNull();
  });
});

describe('buildLimitReport across types', () => {
  const Q_START = '2026-10-01';
  const versions = [M_TO_Q, Q_FROM_OCT];

  const row = (
    period_type: LimitPeriodType,
    bucket: string,
    total: string,
    category_id: string | null = 'food',
  ): SpentRow => ({
    target: categoryTarget(category_id),
    category_id,
    category_name: null,
    category_archived: false,
    bucket,
    period_type,
    total,
    unconverted_lines: 0,
  });

  const quarterInput = (spent: SpentRow[]): LimitReportInput => ({
    type: QUARTERLY,
    start: Q_START,
    end: '2027-01-01',
    currency: Currency.EUR,
    chains: chainPeriods(QUARTERLY, Q_START, versions, []),
    versions,
    targets: new Map([
      [
        'category:food',
        {
          target: { type: 'category', id: 'food' },
          name: 'Food',
          archived: false,
        },
      ],
    ]),
    baseLimits: new Map<string, string | null>([
      ...months(1, 9).map((m): [string, string] => [`v-m|${m}`, '100']),
      [`v-q|${Q_START}`, '300'],
    ]),
    spent: [
      ...months(1, 8).map((m) => row(MONTHLY, m, '100')),
      row(MONTHLY, '2026-09-01', '110'),
      ...spent,
    ],
    stops: [],
    unconverted: [],
  });

  it('carries the September debt into Q4', () => {
    const report = buildLimitReport(
      quarterInput([row(QUARTERLY, Q_START, '50')]),
    );
    expect(report.categories[0]).toMatchObject({
      carried_in: -10,
      limit: 290,
      spent: 50,
      remaining: 240,
      carried_from: { period_type: MONTHLY, period_start: '2026-09-01' },
      carries_to: { period_type: QUARTERLY, period_start: '2027-01-01' },
    });
  });

  it('keeps buckets of different types apart', () => {
    const report = buildLimitReport(
      quarterInput([
        row(QUARTERLY, Q_START, '50'),
        row(MONTHLY, Q_START, '999'),
      ]),
    );
    expect(report.categories[0]).toMatchObject({ spent: 50, remaining: 240 });
  });

  it('other_spent counts buckets of the report type only', () => {
    const report = buildLimitReport(
      quarterInput([
        row(MONTHLY, Q_START, '7', null),
        row(QUARTERLY, Q_START, '20', null),
      ]),
    );
    expect(report.other_spent).toBe(20);
  });
});
