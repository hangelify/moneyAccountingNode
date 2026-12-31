import { Currency } from '../../types/currency.enum';
import {
  billedSum,
  matchBankToBill,
  type BankBillMatch,
  type BankCharge,
  type BillToMatch,
} from './bank-bill-match';

const charge: BankCharge = {
  amount: '-100.00',
  currency: Currency.MDL,
  operation_date: '2026-10-03',
  booking_date: '2026-10-05',
  raw_merchant: 'LINELLA 222',
};
const bill: BillToMatch = {
  amount: 100,
  currency: Currency.MDL,
  bill_date: '2026-10-03',
  market_id: null,
  market_name: 'Linella',
};
const inEur: Partial<BankCharge> = {
  amount: '-831.16',
  original_amount: '-40.70',
  original_currency: Currency.EUR,
};

/** The bank took 5 MDL for a purchase of 5000. */
const withFee: Partial<BankCharge> = {
  amount: '-5005.00',
  original_amount: '-5000.00',
  original_currency: Currency.MDL,
};

type Rating = Pick<BankBillMatch, 'level' | 'reasons'>;
type Case = [
  name: string,
  charge: Partial<BankCharge>,
  bill: Partial<BillToMatch>,
  expected: Rating,
];

const sure: Rating = {
  level: 'strong',
  reasons: ['same_amount', 'same_market'],
};
const otherShop: Rating = {
  level: 'weak',
  reasons: ['same_amount', 'other_market'],
};
const unknownShop: Rating = {
  level: 'weak',
  reasons: ['same_amount', 'unknown_market'],
};
const tip: Rating = {
  level: 'weak',
  reasons: ['amount_above_bill', 'same_market'],
};
const none: Rating = { level: 'none', reasons: [] };

const dates: Case[] = [
  ['exact match', {}, {}, sure],
  ['the day before', {}, { bill_date: '2026-10-02' }, sure],
  ['two days before', {}, { bill_date: '2026-10-01' }, none],
  ['the day after booking', {}, { bill_date: '2026-10-06' }, sure],
  ['two days after booking', {}, { bill_date: '2026-10-07' }, none],
  [
    'not booked, the next day',
    { booking_date: null },
    { bill_date: '2026-10-04' },
    sure,
  ],
  [
    'not booked, two days later',
    { booking_date: null },
    { bill_date: '2026-10-05' },
    none,
  ],
  [
    "across a month's end",
    { operation_date: '2026-11-01', booking_date: '2026-11-02' },
    { bill_date: '2026-10-31' },
    sure,
  ],
];

const shops: Case[] = [
  ['another shop', {}, { market_name: 'KFC' }, otherShop],
  ['a manual expense without a shop', {}, { market_name: null }, unknownShop],
  [
    'both names blank',
    { raw_merchant: ' ' },
    { market_name: ' ' },
    unknownShop,
  ],
  ['a blank bank name', { raw_merchant: ' ' }, {}, unknownShop],
  [
    'no market ids, another shop',
    { market_id: null },
    { market_name: 'KFC' },
    otherShop,
  ],
  [
    'same market id, other name',
    { market_id: 'm1' },
    { market_id: 'm1', market_name: 'KFC' },
    sure,
  ],
  [
    'other market id, same name',
    { market_id: 'm1' },
    { market_id: 'm2' },
    sure,
  ],
  [
    'other market id, no name',
    { market_id: 'm1' },
    { market_id: 'm2', market_name: null },
    unknownShop,
  ],
];

const sums: Case[] = [
  ['a tip of exactly 15%', { amount: '-115.00' }, {}, tip],
  ['a cent over 15%', { amount: '-115.01' }, {}, none],
  ['15% of odd cents', { amount: '-38.32' }, { amount: 33.33 }, tip],
  [
    'a cent over 15% of odd cents',
    { amount: '-38.33' },
    { amount: 33.33 },
    none,
  ],
  [
    'a tip, a bill of the next day',
    { amount: '-110.00' },
    { bill_date: '2026-10-04' },
    none,
  ],
  [
    'a tip, a bill of the day before',
    { amount: '-110.00' },
    { bill_date: '2026-10-02' },
    none,
  ],
  ['a tip, another shop', { amount: '-110.00' }, { market_name: 'KFC' }, none],
  ['a tip, unknown shop', { amount: '-110.00' }, { market_name: null }, none],
  ['charged a cent less', { amount: '-99.99' }, {}, none],
  ['a zero bill', {}, { amount: 0 }, none],
  ['money received', { amount: '100.00' }, {}, none],
  ['a fee, a bill of the purchase', withFee, { amount: 5000 }, sure],
  ['a fee, a bill of the debited sum', withFee, { amount: 5005 }, sure],
  ['a fee, a sum in between', withFee, { amount: 5002 }, none],
  ['a fee and a tip', withFee, { amount: 4500 }, tip],
  ['a fee, 15% of the purchase only', withFee, { amount: 4350 }, tip],
  ['a fee, a tip over 15%', withFee, { amount: 4347 }, none],
];

const currencies: Case[] = [
  [
    'a EUR purchase, a EUR bill',
    inEur,
    { amount: 40.7, currency: Currency.EUR },
    sure,
  ],
  [
    'a EUR purchase, a bill of the charged MDL',
    inEur,
    { amount: 831.16 },
    none,
  ],
  ['another currency', {}, { currency: Currency.EUR }, none],
  ['a bill without a currency', {}, { currency: null }, none],
];

describe('matchBankToBill', () => {
  it.each([...dates, ...shops, ...sums, ...currencies])(
    '%s',
    (_name, chargeOver, billOver, expected) => {
      expect(
        matchBankToBill({ ...charge, ...chargeOver }, { ...bill, ...billOver }),
      ).toMatchObject(expected);
    },
  );

  it.each([
    ['2026-10-03', 0],
    ['2026-10-06', 3],
    ['2026-10-02', 1],
    ['2026-10-01', 2],
  ])('a bill of %s is %i days away', (bill_date, days) => {
    expect(matchBankToBill(charge, { ...bill, bill_date }).day_distance).toBe(
      days,
    );
  });

  it('rates two equal charges alike: the caller picks one', () => {
    const levels = [charge, { ...charge }].map(
      (c) => matchBankToBill(c, bill).level,
    );
    expect(levels).toEqual(['strong', 'strong']);
  });
});

describe('billedSum', () => {
  it.each<[string, Partial<BankCharge>, number, Currency]>([
    ['the debited sum, fee included', withFee, 5005, Currency.MDL],
    ['the purchase abroad', inEur, 40.7, Currency.EUR],
    ['the amount without an original', {}, 100, Currency.MDL],
  ])('is %s', (_name, over, amount, currency) => {
    expect(billedSum({ ...charge, ...over })).toEqual({ amount, currency });
  });
});
