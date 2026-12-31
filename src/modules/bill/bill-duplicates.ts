import type { BillSource } from '../../types/bill-source.enum';
import type { Currency } from '../../types/currency.enum';

export type DuplicateMatch = 'fiscal' | 'strong' | 'weak';

export type AmountReason = 'same_amount' | 'amount_above_bill';
export type MarketReason = 'same_market' | 'other_market' | 'unknown_market';
/** What of a pair was compared, and how it came out. */
export type MatchReason = AmountReason | MarketReason;

/** What a bill or a draft is compared on. `market_name` is the resolved name or the raw one. */
export interface DuplicateProbe {
  amount: number;
  currency: Currency | null;
  bill_date: string;
  market_id: string | null;
  market_name: string | null;
  fiscal_register_id: string | null;
  fiscal_receipt_number: string | null;
  purchase_time: string | null;
}

export interface CandidateRow extends DuplicateProbe {
  id: string;
  /** Only used to order ties. */
  created_at: string;
  created_by_name: string | null;
  source: BillSource;
}

export interface RankedCandidate {
  row: CandidateRow;
  match: DuplicateMatch;
  /** The sum, when it is equal or has a tip, then the shop. */
  reasons: MatchReason[];
  /** Days between the two. */
  distance: number;
}

const RANK: Record<DuplicateMatch, number> = { fiscal: 0, strong: 1, weak: 2 };
const DAY_MS = 86_400_000;

/** Trimmed lower case; blank counts as absent. */
function normalize(v: string | null): string | null {
  const s = v?.trim().toLowerCase();
  return s ? s : null;
}

export function cents(amount: number): number {
  return Math.round(amount * 100);
}

/** Whole days between two `YYYY-MM-DD` days, computed in UTC so no zone shifts it. */
export function dayDistance(a: string, b: string): number {
  return Math.abs(Date.parse(a) - Date.parse(b)) / DAY_MS;
}

/** Null when the two cannot be one purchase. */
function classify(
  probe: DuplicateProbe,
  row: CandidateRow,
  dateToleranceDays: number,
): Pick<RankedCandidate, 'match' | 'reasons'> | null {
  const pName = normalize(probe.market_name);
  const rName = normalize(row.market_name);
  let market: MarketReason = pName && rName ? 'other_market' : 'unknown_market';
  if (
    (probe.market_id !== null && probe.market_id === row.market_id) ||
    (pName && pName === rName)
  ) {
    market = 'same_market';
  }
  const sameAmount =
    cents(probe.amount) === cents(row.amount) &&
    probe.currency === row.currency;

  const pRegister = normalize(probe.fiscal_register_id);
  const rRegister = normalize(row.fiscal_register_id);
  const pReceipt = normalize(probe.fiscal_receipt_number);
  const rReceipt = normalize(row.fiscal_receipt_number);

  if (pRegister && pReceipt && rRegister && rReceipt) {
    if (pRegister === rRegister && pReceipt === rReceipt) {
      return {
        match: 'fiscal',
        reasons: sameAmount ? ['same_amount', market] : [market],
      };
    }
  }
  // Two receipts of the same register are two purchases.
  if (pRegister && pRegister === rRegister && pReceipt && rReceipt) {
    if (pReceipt !== rReceipt) return null;
  }

  if (!sameAmount) return null;
  if (dayDistance(probe.bill_date, row.bill_date) > dateToleranceDays) {
    return null;
  }

  const sameTime =
    probe.purchase_time !== null && probe.purchase_time === row.purchase_time;
  return {
    match: market === 'same_market' || sameTime ? 'strong' : 'weak',
    reasons: ['same_amount', market],
  };
}

/** The better match, then the nearest day, then the newest bill. */
function byRank(a: RankedCandidate, b: RankedCandidate): number {
  return (
    RANK[a.match] - RANK[b.match] ||
    a.distance - b.distance ||
    (a.row.created_at < b.row.created_at
      ? 1
      : a.row.created_at > b.row.created_at
        ? -1
        : 0)
  );
}

/** Likely duplicates of `probe` among `rows`: fiscal, strong, weak, then closest date, then newest. */
export function rankCandidates(
  probe: DuplicateProbe,
  rows: CandidateRow[],
  opts: { dateToleranceDays: number; limit: number; fiscalOnly?: boolean },
): RankedCandidate[] {
  const ranked: RankedCandidate[] = [];
  for (const row of rows) {
    const found = classify(probe, row, opts.dateToleranceDays);
    // Fiscal-only probes have no reliable date or total to rank by.
    if (found && (!opts.fiscalOnly || found.match === 'fiscal')) {
      ranked.push({
        row,
        ...found,
        distance: opts.fiscalOnly
          ? 0
          : dayDistance(probe.bill_date, row.bill_date),
      });
    }
  }
  return ranked.toSorted(byRank).slice(0, opts.limit);
}

/** Of two matches of one bill, either of which may be absent. */
export function betterMatch<M extends DuplicateMatch | undefined>(
  a: M,
  b: M,
): M {
  if (!a || !b) return a ?? b;
  return RANK[a] <= RANK[b] ? a : b;
}

/**
 * One list, each bill once: with the better match and the reasons of the bank
 * operation, which knows more than the bill made from it.
 */
export function mergeCandidates(
  ordinary: RankedCandidate[],
  bank: RankedCandidate[],
  limit: number,
): RankedCandidate[] {
  const merged = new Map(ordinary.map((found) => [found.row.id, found]));
  for (const found of bank) {
    const known = merged.get(found.row.id);
    merged.set(
      found.row.id,
      known
        ? {
            ...found,
            match: betterMatch(known.match, found.match),
            distance: Math.min(known.distance, found.distance),
          }
        : found,
    );
  }
  return [...merged.values()].toSorted(byRank).slice(0, limit);
}
