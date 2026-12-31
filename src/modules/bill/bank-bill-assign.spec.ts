import { BillSource } from '../../types/bill-source.enum';
import { Currency } from '../../types/currency.enum';
import {
  assignBills,
  type CandidateBill,
  type ChargeToMatch,
} from './bank-bill-assign';

const charge = (
  id: string,
  over: Partial<ChargeToMatch> = {},
): ChargeToMatch => ({
  id,
  amount: '-100.00',
  currency: Currency.MDL,
  operation_date: '2026-10-03',
  booking_date: '2026-10-05',
  raw_merchant: 'LINELLA 222',
  ...over,
});

const bill = (
  id: string,
  over: Partial<CandidateBill> = {},
): CandidateBill => ({
  id,
  amount: 100,
  currency: Currency.MDL,
  bill_date: '2026-10-03',
  market_id: null,
  market_name: 'Linella',
  source: BillSource.PHOTO,
  created_by_name: 'Ana',
  ...over,
});

/** The id of the bill each charge gets. */
const pairs = (
  charges: ChargeToMatch[],
  bills: CandidateBill[],
  maxPairs?: number,
): Record<string, string> =>
  Object.fromEntries(
    [...assignBills(charges, bills, maxPairs)].map(([id, match]) => [
      id,
      match.bill.id,
    ]),
  );

const levelOf = (
  one: ChargeToMatch,
  other: CandidateBill,
): string | undefined => assignBills([one], [other]).get(one.id)?.level;

describe('assignBills', () => {
  it('gives a bill to one charge', () => {
    const only = bill('b1');
    expect(assignBills([charge('c1'), charge('c2')], [only])).toEqual(
      new Map([
        [
          'c1',
          {
            bill: only,
            level: 'strong',
            reasons: ['same_amount', 'same_market'],
          },
        ],
      ]),
    );
  });

  it('gives each charge its own bill', () => {
    const matches = assignBills(
      [charge('c1'), charge('c2')],
      [bill('b1'), bill('b2')],
    );
    expect([...matches].map(([id, m]) => [id, m.bill.id, m.level])).toEqual([
      ['c1', 'b1', 'strong'],
      ['c2', 'b2', 'strong'],
    ]);
  });

  it('puts a sure match first', () => {
    const charges = [charge('weak', { raw_merchant: 'KFC' }), charge('sure')];
    expect(pairs(charges, [bill('b1')])).toEqual({ sure: 'b1' });
  });

  it('puts an equal sum before a tip', () => {
    const charges = [
      charge('tip', { amount: '-110.00' }),
      charge('equal', { raw_merchant: 'KFC' }),
    ];
    expect(pairs(charges, [bill('b1')])).toEqual({ equal: 'b1' });
  });

  it('prefers the nearest day', () => {
    const next = bill('b0', { bill_date: '2026-10-04' });
    const same = [bill('b2'), bill('b1')];
    expect(pairs([charge('c1')], [next, ...same])).toEqual({ c1: 'b1' });
  });

  it('falls back to the next bill', () => {
    const charges = [
      charge('late', { operation_date: '2026-10-04' }),
      charge('exact'),
    ];
    const bills = [bill('b1'), bill('b2', { bill_date: '2026-10-06' })];
    expect(pairs(charges, bills)).toEqual({ exact: 'b1', late: 'b2' });
  });

  it('knows a shop by its market', () => {
    expect(
      levelOf(
        charge('c1', { market_id: 'm1' }),
        bill('b1', { market_id: 'm1', market_name: 'KFC' }),
      ),
    ).toBe('strong');
  });

  it('leaves a bank bill out', () => {
    const own = bill('b1', { source: BillSource.BANK });
    expect(assignBills([charge('c1')], [own])).toEqual(new Map());
  });

  it('finds a bill of the debited sum', () => {
    const fee = charge('c1', {
      amount: '-5005.00',
      original_amount: '-5000.00',
      original_currency: Currency.MDL,
    });
    expect(levelOf(fee, bill('b1', { amount: 5005 }))).toBe('strong');
    expect(levelOf(fee, bill('b1', { amount: 5000 }))).toBe('strong');
    expect(levelOf(fee, bill('b1', { amount: 4500 }))).toBe('weak');
  });

  it('finds a bill of the purchase abroad', () => {
    const abroad = charge('c1', {
      amount: '-831.16',
      original_amount: '-40.70',
      original_currency: Currency.EUR,
    });
    const inEur = bill('b1', { amount: 40.7, currency: Currency.EUR });
    expect(levelOf(abroad, inEur)).toBe('strong');
    expect(levelOf(abroad, bill('b1', { amount: 831.16 }))).toBeUndefined();
  });

  it('finds a tip of exactly 15%', () => {
    const tip = charge('c1', { amount: '-38.32' });
    expect(levelOf(tip, bill('b1', { amount: 33.33 }))).toBe('weak');
  });

  it('reads long names in part', () => {
    const long = bill('b1', { market_name: 'a'.repeat(100_000) });
    const one = charge('c1', { raw_merchant: 'A'.repeat(255) });
    expect(levelOf(one, long)).toBe('strong');
  });

  it('stops at the limit', () => {
    const charges = [charge('c1'), charge('c2', { amount: '-7.00' })];
    const bills = [bill('b1'), bill('b2', { amount: 7 })];
    expect(pairs(charges, bills, 1)).toEqual({ c1: 'b1' });
    expect(pairs(charges, bills, 2)).toEqual({ c1: 'b1', c2: 'b2' });
  });

  it('does not spend the limit on bills of other days', () => {
    const old = Array.from({ length: 10 }, (_, i) =>
      bill(`old-${String(i)}`, { bill_date: '2026-09-01' }),
    );
    expect(pairs([charge('c1')], [...old, bill('b1')], 1)).toEqual({
      c1: 'b1',
    });
  });

  it('stays fast on equal rows', () => {
    const ids = Array.from({ length: 3000 }, (_, i) => String(i));
    const matches = assignBills(
      ids.map((id) => charge(id)),
      ids.map((id) => bill(id)),
    );
    // The limit is spent on the first rows, each compared with every bill.
    expect(matches.size).toBe(Math.ceil(200_000 / 3000));
    const given = [...matches.values()].map((match) => match.bill.id);
    expect(new Set(given).size).toBe(given.length);
  });
});
