import { normalizeMerchant } from '../../common/utils/merchant-name';
import type { Currency } from '../../types/currency.enum';
import { cents, dayDistance } from './bill-duplicates';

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

type AmountReason = 'same_amount' | 'amount_above_bill';
type MarketReason = 'same_market' | 'other_market' | 'unknown_market';

export interface BankBillMatch {
  level: 'strong' | 'weak' | 'none';
  /** The sum, then the shop; empty when the level is none. */
  reasons: (AmountReason | MarketReason)[];
  /** Days between the bill and the operation, to prefer the closest bill. */
  day_distance: number;
}

/**
 * How far a bill's date may be outside the days from the operation to its
 * booking: a night purchase or a receipt with the neighbouring day.
 */
const DATE_SLACK_DAYS = 1;

/**
 * A tip on top of the bill, in percent of the bill. Only on the day of the
 * operation and only upwards: in the maib fixtures that confuses 3 of 390
 * purchases with another one, against 22 for 15% either way on any day a bill
 * may have.
 */
const MAX_TIP_PERCENT = 15;

/**
 * Tells whether a bank transaction and a bill are the same purchase (HAN-75).
 * A strong pair is linked unless the user objects and its spending is counted
 * once, so any doubt makes it weak. Rates one pair only: with two equal
 * purchases both are strong, and the caller gives each bill one transaction.
 */
export function matchBankToBill(
  charge: BankCharge,
  bill: BillToMatch,
): BankBillMatch {
  const day_distance = dayDistance(bill.bill_date, charge.operation_date);
  const amount = compareAmounts(charge, bill);
  const market = compareMarkets(charge, bill);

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

/** Null when the sums cannot be of one purchase. */
function compareAmounts(
  charge: BankCharge,
  bill: BillToMatch,
): AmountReason | null {
  // The receipt shows the currency of the purchase, not of the account.
  const [amount, currency] =
    charge.original_amount && charge.original_currency
      ? [charge.original_amount, charge.original_currency]
      : [charge.amount, charge.currency];
  const charged = -cents(Number(amount));
  const billed = cents(bill.amount);
  if (charged <= 0 || currency !== bill.currency) return null;
  if (charged === billed) return 'same_amount';
  return charged > billed && charged * 100 <= billed * (100 + MAX_TIP_PERCENT)
    ? 'amount_above_bill'
    : null;
}

function compareMarkets(charge: BankCharge, bill: BillToMatch): MarketReason {
  if (charge.market_id && charge.market_id === bill.market_id) {
    return 'same_market';
  }
  const charged = normalizeMerchant(charge.raw_merchant);
  const billed = normalizeMerchant(bill.market_name ?? '');
  if (!charged || !billed) return 'unknown_market';
  return charged.key === billed.key ? 'same_market' : 'other_market';
}

function isDateInWindow(charge: BankCharge, billDate: string): boolean {
  const first = charge.operation_date;
  const last = charge.booking_date ?? first;
  if (billDate < first) return dayDistance(billDate, first) <= DATE_SLACK_DAYS;
  return billDate <= last || dayDistance(billDate, last) <= DATE_SLACK_DAYS;
}
