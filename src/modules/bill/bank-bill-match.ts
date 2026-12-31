import { cutText } from '../../common/utils/cut-text';
import { normalizeMerchant } from '../../common/utils/merchant-name';
import type { Currency } from '../../types/currency.enum';
import {
  type AmountReason,
  cents,
  dayDistance,
  type MarketReason,
  type MatchReason,
} from './bill-duplicates';

export type { MatchReason };

/** A statement row as it is compared; a BankTransaction fits, plus its market. */
export interface BankCharge {
  /** Signed decimal: negative when the account was charged. */
  amount: string;
  currency: Currency;
  /** The signed amount in the currency of the purchase. */
  original_amount?: string | null;
  original_currency?: Currency | null;
  /** `YYYY-MM-DD` */
  operation_date: string;
  /** `YYYY-MM-DD` */
  booking_date?: string | null;
  raw_merchant: string;
  /** The household's market the bank's name leads to, when it is known. */
  market_id?: string | null;
}

export interface BillToMatch {
  amount: number;
  currency: Currency | null;
  /** `YYYY-MM-DD` */
  bill_date: string;
  market_id: string | null;
  /** The market's name or the one read from the receipt. */
  market_name: string | null;
}

export interface BankBillMatch {
  level: 'strong' | 'weak' | 'none';
  /** The sum, then the shop; empty when the level is none. */
  reasons: MatchReason[];
  /** Days between the bill and the operation, to prefer the closest bill. */
  day_distance: number;
}

/**
 * How far a bill's date may be outside the days from the operation to its
 * booking: a night purchase or a receipt with the neighbouring day.
 */
export const DATE_SLACK_DAYS = 1;

/**
 * A tip on top of the bill, in percent of the bill. Only on the day of the
 * operation and only upwards: in the maib fixtures that confuses 3 of 390
 * purchases with another one, against 22 for 15% either way on any day a bill
 * may have.
 */
const MAX_TIP_PERCENT = 15;

/** A longer name is compared by its start. */
const MAX_NAME_LENGTH = 255;

type ChargedSums = Pick<
  BankCharge,
  'amount' | 'currency' | 'original_amount' | 'original_currency'
>;

/**
 * Tells whether a bank transaction and a bill are the same purchase (HAN-75).
 * A strong pair is linked unless the user objects and its spending is counted
 * once, so any doubt makes it weak. Rates one pair only: with two equal
 * purchases both are strong, and `assignBills` gives each bill one of them.
 */
export function matchBankToBill(
  charge: BankCharge,
  bill: BillToMatch,
): BankBillMatch {
  return ratePair(
    { charge, key: nameKey(charge.raw_merchant) },
    { bill, key: nameKey(bill.market_name) },
  );
}

/** A merchant's name as pairs compare it; null when it has no word. */
export function nameKey(name: string | null): string | null {
  return normalizeMerchant(cutText(name ?? '', MAX_NAME_LENGTH))?.key ?? null;
}

/** `nameKey` that cleans each name once. */
export function cachedNameKey(): typeof nameKey {
  const known = new Map<string | null, string | null>();
  return (name) => {
    let key = known.get(name);
    if (key === undefined) {
      key = nameKey(name);
      known.set(name, key);
    }
    return key;
  };
}

/** `matchBankToBill` for names that are cleaned already, each by `nameKey`. */
export function ratePair(
  { charge, key }: { charge: BankCharge; key: string | null },
  { bill, key: billKey }: { bill: BillToMatch; key: string | null },
): BankBillMatch {
  const day_distance = dayDistance(bill.bill_date, charge.operation_date);
  const amount = compareAmounts(charge, bill);
  const market =
    charge.market_id && charge.market_id === bill.market_id
      ? 'same_market'
      : compareKeys(key, billKey);

  if (amount === 'same_amount' && isDateInWindow(charge, bill.bill_date)) {
    return {
      level: market === 'same_market' ? 'strong' : 'weak',
      reasons: [amount, market],
      day_distance,
    };
  }
  if (
    amount === 'amount_above_bill' &&
    market === 'same_market' &&
    day_distance === 0
  ) {
    return { level: 'weak', reasons: [amount, market], day_distance };
  }
  return { level: 'none', reasons: [], day_distance };
}

/**
 * What a bill made from the operation costs, without the sign: the purchase
 * sum in another currency, else the debited one, which has the bank's fee.
 */
export function billedSum(charge: ChargedSums): {
  amount: number;
  currency: Currency;
} {
  const { original_amount, original_currency } = charge;
  const [amount, currency] =
    original_amount != null &&
    original_currency != null &&
    original_currency !== charge.currency
      ? [original_amount, original_currency]
      : [charge.amount, charge.currency];
  return { amount: Math.abs(Number(amount)), currency };
}

/** The sums a bill of the operation may have, in cents; none for received money. */
export function chargedSums(charge: ChargedSums): {
  currency: Currency;
  /** The purchase itself, which a tip is counted from. */
  purchase: number;
  /** Every sum that is equal to the bill's: the debited one too, with its fee. */
  equal: number[];
} {
  const debited = -cents(Number(charge.amount));
  // The receipt shows the currency of the purchase, not of the account.
  const [purchase, currency] =
    charge.original_amount && charge.original_currency
      ? [-cents(Number(charge.original_amount)), charge.original_currency]
      : [debited, charge.currency];
  const sums = currency === charge.currency ? [purchase, debited] : [purchase];
  return {
    currency,
    purchase,
    equal: [...new Set(sums)].filter((sum) => sum > 0),
  };
}

/** The smallest bill, in cents, that `purchase` can be with a tip. */
export function smallestTipped(purchase: number): number {
  return Math.ceil((purchase * 100) / (100 + MAX_TIP_PERCENT));
}

/** Null when the sums cannot be of one purchase. */
function compareAmounts(
  charge: BankCharge,
  bill: BillToMatch,
): AmountReason | null {
  const { currency, purchase, equal } = chargedSums(charge);
  const billed = cents(bill.amount);
  if (currency !== bill.currency) return null;
  if (equal.includes(billed)) return 'same_amount';
  return purchase > billed && billed >= smallestTipped(purchase)
    ? 'amount_above_bill'
    : null;
}

function compareKeys(
  charged: string | null,
  billed: string | null,
): MarketReason {
  if (charged === null || billed === null) return 'unknown_market';
  return charged === billed ? 'same_market' : 'other_market';
}

function isDateInWindow(charge: BankCharge, billDate: string): boolean {
  const first = charge.operation_date;
  const last = charge.booking_date ?? first;
  if (billDate < first) return dayDistance(billDate, first) <= DATE_SLACK_DAYS;
  return billDate <= last || dayDistance(billDate, last) <= DATE_SLACK_DAYS;
}
