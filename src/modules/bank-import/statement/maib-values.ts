import { cutText } from '../../../common/utils/cut-text';
import { Currency } from '../../../types/currency.enum';

// How maib prints dates and money. Money stays text or whole cents. What the
// columns of bank_transactions cannot hold is refused.

/** Before the point, in numeric(19,2). */
const MAX_INTEGER_DIGITS = 17;

export function isDate(text: string | undefined): text is string {
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  // PostgreSQL has no year zero.
  if (text.startsWith('0000')) return false;
  const date = new Date(`${text}T00:00:00Z`);
  // An impossible day is invalid or rolls over to the next month.
  return !isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

export function toCurrency(text: string | undefined): Currency | null {
  return Object.values(Currency).find((code) => code === text) ?? null;
}

/** "-1 216.86" → "-1216.86" */
export function toAmount(text: string | undefined): string | null {
  if (!text || !/^-?\d{1,3}(?: \d{3})*\.\d{2}$/.test(text)) return null;
  const amount = text.replaceAll(' ', '');
  const digits = amount.replace('-', '').indexOf('.');
  return digits > MAX_INTEGER_DIGITS ? null : amount;
}

export function toUnsigned(text: string | undefined): string | null {
  return text?.startsWith('-') ? null : toAmount(text);
}

/** The longest seen is 86; a longer one is cleaned and shown at a cost. */
const MAX_TEXT = 500;

export const isDescription = (text: string | undefined): text is string =>
  !!text && text.length <= MAX_TEXT;

/** The text of a line that was not read; it may be of any length. */
export function toWarningText(text: string): string {
  const cut = cutText(text, MAX_TEXT);
  return cut === text ? text : `${cut}…`;
}

export const toCents = (amount: string): bigint =>
  BigInt(amount.replace('.', ''));

export function fromCents(cents: bigint): string {
  const sign = cents < 0n ? '-' : '';
  const digits = cents.toString().replace('-', '').padStart(3, '0');
  return `${sign}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}
