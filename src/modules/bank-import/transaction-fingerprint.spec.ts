import { BankCode } from '../../types/bank-code.enum';
import { Currency } from '../../types/currency.enum';
import {
  fingerprintRows,
  type FingerprintRow,
} from './transaction-fingerprint';

// Rows as maib prints them (test/fixtures/bank-statements/maib).
const CARD = '0000';
const ACCOUNT = '0001';

/** A toll paid twice that day with the same card. */
const row = (overrides: Partial<FingerprintRow> = {}): FingerprintRow => ({
  account_mask: CARD,
  operation_date: '2026-10-04',
  booking_date: '2026-10-05',
  amount: '-92.55',
  currency: Currency.MDL,
  ...overrides,
});

const prints = (...rows: FingerprintRow[]): string[] =>
  fingerprintRows(BankCode.MAIB, rows);

describe('fingerprintRows', () => {
  it('never changes for a stored row', () => {
    // A failure here means stored fingerprints no longer match new ones.
    expect(prints(row(), row())).toEqual([
      'b5c5a1adb719b979ad1063854ec6b4d7be0e889502e954acc30459fc6170fac7',
      '6d6e3173ff845bdec7fb257ce3e8248c66cd11d18910b274db543ddeb1c7d37d',
    ]);
  });

  it('tells identical rows apart', () => {
    const transfer = row({
      account_mask: ACCOUNT,
      operation_date: '2026-09-27',
      booking_date: '2026-09-27',
      amount: '2000.00',
    });
    expect(new Set(prints(transfer, transfer)).size).toBe(2);
  });

  it('recognizes rows of a fuller statement', () => {
    const first = prints(row(), row());
    const fuller = prints(row(), row(), row());
    expect(fuller.slice(0, 2)).toEqual(first);
    expect(first).not.toContain(fuller[2]);
  });

  it('numbers each group on its own', () => {
    const other = row({ amount: '-47.80', booking_date: '2026-10-06' });
    expect(prints(other, row(), other)[1]).toBe(prints(row())[0]);
  });

  it('does not mix booking dates', () => {
    const early = row({ amount: '-42.72', booking_date: '2026-10-05' });
    const late = row({ amount: '-42.72', booking_date: '2026-10-06' });
    expect(prints(late, early)[1]).toBe(prints(early)[0]);
  });

  it.each<[string, Partial<FingerprintRow>]>([
    ['account mask', { account_mask: ACCOUNT }],
    ['operation date', { operation_date: '2026-10-03' }],
    ['booking date', { booking_date: '2026-10-06' }],
    ['missing booking date', { booking_date: null }],
    ['amount', { amount: '-92.56' }],
    ['sign', { amount: '92.55' }],
    ['currency', { currency: Currency.EUR }],
  ])('depends on the %s', (_field, change) => {
    expect(prints(row(change))).not.toEqual(prints(row()));
  });

  it('reads an amount by value', () => {
    const of = (amount: string): string[] => prints(row({ amount }));
    expect(of('-5')).toEqual(of('-5.00'));
    expect(of('-5.0')).toEqual(of('-5.00'));
    expect(of('-0.05')).not.toEqual(of('-0.50'));
  });

  it('accepts missing fields', () => {
    const { operation_date, amount, currency } = row();
    expect(prints({ operation_date, amount, currency })).toEqual(
      prints(row({ account_mask: null, booking_date: null })),
    );
  });

  it.each(['1 216.86', '5.001', 'NaN', ''])(
    'refuses the amount "%s"',
    (amount) => {
      expect(() => prints(row({ amount }))).toThrow('amount');
    },
  );

  it('has nothing to do for an empty statement', () => {
    expect(prints()).toEqual([]);
  });
});
