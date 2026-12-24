import { createHash } from 'node:crypto';
import type { BankCode } from '../../types/bank-code.enum';
import type { Currency } from '../../types/currency.enum';

/** What a fingerprint is made of; a BankTransaction fits. */
export interface FingerprintRow {
  /** Last 4 characters of the account or card: the section of the statement. */
  account_mask?: string | null;
  /** `YYYY-MM-DD` */
  operation_date: string;
  /** `YYYY-MM-DD` */
  booking_date?: string | null;
  /** Signed decimal with at most 2 places. */
  amount: string;
  currency: Currency;
}

/**
 * Fingerprints are stored, and a new statement is compared with them. Any
 * change of the key, this version included, orphans the stored ones: they
 * must be recomputed in the same release.
 */
const KEY_VERSION = 1;

/**
 * One fingerprint per row, in the order of the statement; the same
 * transaction gets the same one in an overlapping statement (HAN-67).
 *
 * Rows alike in every field are numbered in the order they are printed: two
 * equal purchases of a day are two transactions. The description is left out,
 * as a bank may print it differently later. Pass the whole statement at once,
 * without the rows still in processing: those have no booking date yet.
 */
export function fingerprintRows(
  bank: BankCode,
  rows: FingerprintRow[],
): string[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const key = [
      KEY_VERSION,
      bank,
      row.account_mask ?? null,
      row.operation_date,
      row.booking_date ?? null,
      toCents(row.amount),
      row.currency,
    ];
    const group = JSON.stringify(key);
    const ordinal = seen.get(group) ?? 0;
    seen.set(group, ordinal + 1);
    return createHash('sha256')
      .update(JSON.stringify([...key, ordinal]))
      .digest('hex');
  });
}

/** "-92.5" → "-9250", from the digits: no floats on the way. */
function toCents(amount: string): string {
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(amount)) {
    throw new Error('A statement row has a malformed amount');
  }
  const [units = '', fraction = ''] = amount.split('.');
  return BigInt(units + fraction.padEnd(2, '0')).toString();
}
