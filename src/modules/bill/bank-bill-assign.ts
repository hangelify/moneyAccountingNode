import { BillSource } from '../../types/bill-source.enum';
import {
  type BankBillMatch,
  type BankCharge,
  type BillToMatch,
  chargedSums,
  DATE_SLACK_DAYS,
  type MatchReason,
  nameKey,
  ratePair,
  smallestTipped,
} from './bank-bill-match';
import { cents } from './bill-duplicates';

const MAX_PAIRS = 200_000;
const DAY_MS = 86_400_000;

/** A purchase of a statement; `id` is the row's. */
export interface ChargeToMatch extends BankCharge {
  id: string;
}

export interface CandidateBill extends BillToMatch {
  id: string;
  source: BillSource;
  created_by_name: string | null;
}

export interface BankMatch {
  bill: CandidateBill;
  level: 'strong' | 'weak';
  reasons: MatchReason[];
}

/** A bill as it is looked up, with its cleaned name. */
interface IndexedBill {
  bill: CandidateBill;
  key: string | null;
  cents: number;
  day: number;
}

interface Pair {
  /** The place of the charge in the statement. */
  position: number;
  bill: CandidateBill;
  match: BankBillMatch;
}

/**
 * The bill of each charge, by the charge's id; `charges` are in the order of
 * the statement. A charge has at most one bill and a bill one charge: sure
 * pairs go first, then an equal sum before a tip, the nearest day, the order
 * of the statement and the bill's id. Looks at `maxPairs` pairs at most: the
 * charges after them get nothing.
 */
export function assignBills(
  charges: ChargeToMatch[],
  bills: CandidateBill[],
  maxPairs = MAX_PAIRS,
): Map<string, BankMatch> {
  const matches = new Map<string, BankMatch>();
  const taken = new Set<string>();
  for (const { position, bill, match } of findPairs(
    charges,
    bills,
    maxPairs,
  ).toSorted(byPreference)) {
    const id = charges[position]?.id;
    if (id === undefined || match.level === 'none') continue;
    if (matches.has(id) || taken.has(bill.id)) continue;
    matches.set(id, { bill, level: match.level, reasons: match.reasons });
    taken.add(bill.id);
  }
  return matches;
}

/** The pairs that may be one purchase, among the first `maxPairs` looked at. */
function findPairs(
  charges: ChargeToMatch[],
  bills: CandidateBill[],
  maxPairs: number,
): Pair[] {
  const likely = indexBills(bills);
  const keyOf = cached(nameKey);
  const pairs: Pair[] = [];
  let looked = 0;
  for (const [position, charge] of charges.entries()) {
    const key = keyOf(charge.raw_merchant);
    for (const { bill, key: billKey } of likely(charge)) {
      if (looked++ >= maxPairs) return pairs;
      const match = ratePair({ charge, key }, { bill, key: billKey });
      if (match.level !== 'none') pairs.push({ position, bill, match });
    }
  }
  return pairs;
}

/** Finds the bills whose sum and day fit a charge, without reading the others. */
function indexBills(
  bills: CandidateBill[],
): (charge: BankCharge) => Generator<IndexedBill> {
  const keyOf = cached(nameKey);
  const indexed = bills
    // An operation made it: it is another purchase.
    .filter(({ source }) => source !== BillSource.BANK)
    .map((bill) => ({
      bill,
      key: keyOf(bill.market_name ?? ''),
      cents: cents(bill.amount),
      day: dayNumber(bill.bill_date),
    }));
  const bySum = groupBy(
    indexed.toSorted((a, b) => a.day - b.day),
    ({ bill, cents: sum }) => `${String(bill.currency)}|${String(sum)}`,
  );
  const byDay = groupBy(
    indexed.toSorted((a, b) => a.cents - b.cents),
    ({ bill, day }) => `${String(bill.currency)}|${String(day)}`,
  );

  return function* (charge) {
    const { currency, purchase, equal } = chargedSums(charge);
    const first = dayNumber(charge.operation_date);
    const last = dayNumber(charge.booking_date ?? charge.operation_date);
    for (const sum of equal) {
      yield* between(
        bySum.get(`${currency}|${String(sum)}`),
        (found) => found.day,
        first - DATE_SLACK_DAYS,
        Math.max(first, last) + DATE_SLACK_DAYS,
      );
    }
    if (purchase <= 0) return;
    yield* between(
      byDay.get(`${currency}|${String(first)}`),
      (found) => found.cents,
      smallestTipped(purchase),
      purchase - 1,
    );
  };
}

/** The items from `min` to `max`; `items` are sorted by `value`. */
function* between(
  items: IndexedBill[] = [],
  value: (item: IndexedBill) => number,
  min: number,
  max: number,
): Generator<IndexedBill> {
  let start = 0;
  let end = items.length;
  while (start < end) {
    const middle = (start + end) >> 1;
    const item = items[middle];
    if (item && value(item) < min) start = middle + 1;
    else end = middle;
  }
  for (let i = start; i < items.length; i++) {
    const item = items[i];
    if (!item || value(item) > max) return;
    yield item;
  }
}

function groupBy(
  items: IndexedBill[],
  keyOf: (item: IndexedBill) => string,
): Map<string, IndexedBill[]> {
  const groups = new Map<string, IndexedBill[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

function cached(
  read: (name: string) => string | null,
): (name: string) => string | null {
  const known = new Map<string, string | null>();
  return (name) => {
    let key = known.get(name);
    if (key === undefined) {
      key = read(name);
      known.set(name, key);
    }
    return key;
  };
}

function dayNumber(date: string): number {
  return Date.parse(date) / DAY_MS;
}

function byPreference(a: Pair, b: Pair): number {
  return (
    rank(a) - rank(b) ||
    a.match.day_distance - b.match.day_distance ||
    a.position - b.position ||
    (a.bill.id < b.bill.id ? -1 : 1)
  );
}

/** A sure pair, then an equal sum, then a tip. */
function rank({ match: { level, reasons } }: Pair): number {
  if (level === 'strong') return 0;
  return reasons.includes('same_amount') ? 1 : 2;
}
