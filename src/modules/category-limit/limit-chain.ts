import { Currency } from '../../types/currency.enum';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import {
  addDays,
  limitPeriodEnd,
  limitPeriodStart,
} from '../../common/utils/period-range';

// Carry chains of the limits report (HAN-25, HAN-157): pure, no I/O.

/** A limit version read for the report (of any period type). */
export interface ReportVersion {
  id: string;
  category_id: string;
  amount: string;
  currency: Currency;
  effective_from: string;
  effective_to: string | null;
  period_type: LimitPeriodType;
}

/** A "do not carry over" mark on the period `(period_type, period_start)`. */
export interface CarryStop {
  category_id: string;
  period_start: string;
  period_type: LimitPeriodType;
}

/** A limit period identified by its type and first day. */
export interface LimitPeriodRef {
  period_type: LimitPeriodType;
  period_start: string;
}

/** A period of a carry chain; its type is `version.period_type`. */
export interface ChainPeriod {
  period_start: string;
  version: ReportVersion;
}

/** Key of a category's period: `${category}|${type}|${start}`. */
export const periodKey = (
  categoryId: string,
  type: LimitPeriodType,
  start: string,
): string => `${categoryId}|${type}|${start}`;

const covers = (v: ReportVersion, day: string): boolean =>
  v.effective_from <= day && (v.effective_to === null || v.effective_to > day);

export const stopKeys = (stops: CarryStop[]): Set<string> =>
  new Set(
    stops.map((s) => periodKey(s.category_id, s.period_type, s.period_start)),
  );

export const byCategoryId = (
  versions: ReportVersion[],
): Map<string, ReportVersion[]> => {
  const byCategory = new Map<string, ReportVersion[]>();
  for (const v of versions) {
    const own = byCategory.get(v.category_id) ?? [];
    own.push(v);
    byCategory.set(v.category_id, own);
  }
  return byCategory;
};

/**
 * The chain period before the one starting at `start`, of any type: the
 * period of the version in force the day before, provided it ends exactly on
 * `start` and carries no stop. `own` are the category's versions.
 */
function previousPeriod(
  categoryId: string,
  start: string,
  own: ReportVersion[],
  stopped: Set<string>,
): ChainPeriod | undefined {
  const day = addDays(start, -1);
  const version = own.find((v) => covers(v, day));
  if (!version) return undefined;
  // A period that does not end on `start` overlaps it: the chain breaks.
  if (limitPeriodEnd(version.period_type, day) !== start) return undefined;
  const periodStart = limitPeriodStart(version.period_type, day);
  if (stopped.has(periodKey(categoryId, version.period_type, periodStart))) {
    return undefined;
  }
  return { period_start: periodStart, version };
}

/**
 * Chain periods of each category, from its first period up to `start`, in
 * ascending order; earlier periods may be of other types. Only categories
 * with a version of `type` in `start` get a key. A stop on period P ends the
 * chain before P's successor; a stop on `start` has no effect.
 */
export function chainPeriods(
  type: LimitPeriodType,
  start: string,
  versions: ReportVersion[],
  stops: CarryStop[],
): Map<string, ChainPeriod[]> {
  const stopped = stopKeys(stops);
  const chains = new Map<string, ChainPeriod[]>();
  for (const [categoryId, own] of byCategoryId(versions)) {
    const head = own.find((v) => v.period_type === type && covers(v, start));
    if (!head) continue;
    const chain: ChainPeriod[] = [];
    let p: ChainPeriod | undefined = { period_start: start, version: head };
    while (p) {
      chain.unshift(p);
      p = previousPeriod(categoryId, p.period_start, own, stopped);
    }
    chains.set(categoryId, chain);
  }
  return chains;
}

/**
 * The period `period`'s remainder would carry into, ignoring stops: the
 * period of the version in force on its end, unless its own version closes
 * before that end. `versions` are the category's versions of all types.
 */
export function nextPeriod(
  period: ChainPeriod,
  versions: ReportVersion[],
): LimitPeriodRef | null {
  const { version } = period;
  const end = limitPeriodEnd(version.period_type, period.period_start);
  if (!covers(version, addDays(end, -1))) return null;
  const next = versions.find((v) => covers(v, end));
  return next ? { period_type: next.period_type, period_start: end } : null;
}

export const refOf = (p: ChainPeriod): LimitPeriodRef => ({
  period_type: p.version.period_type,
  period_start: p.period_start,
});
