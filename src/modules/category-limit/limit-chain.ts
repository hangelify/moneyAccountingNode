import { Currency } from '../../types/currency.enum';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import {
  addDays,
  limitPeriodEnd,
  limitPeriodStart,
} from '../../common/utils/period-range';
import { type LimitTarget, targetKey } from './limit-target';

// Carry chains of the limits report (HAN-25, HAN-157): pure, no I/O.

/** A limit version read for the report (of any period type). */
export interface ReportVersion {
  id: string;
  target: LimitTarget;
  amount: string;
  currency: Currency;
  effective_from: string;
  effective_to: string | null;
  period_type: LimitPeriodType;
}

/** A "do not carry over" mark on the period `(period_type, period_start)`. */
export interface CarryStop {
  target: LimitTarget;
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

/** Key of a target's period: `${targetKey}|${type}|${start}`. */
export const periodKey = (
  key: string,
  type: LimitPeriodType,
  start: string,
): string => `${key}|${type}|${start}`;

const covers = (v: ReportVersion, day: string): boolean =>
  v.effective_from <= day && (v.effective_to === null || v.effective_to > day);

export const stopKeys = (stops: CarryStop[]): Set<string> =>
  new Set(
    stops.map((s) =>
      periodKey(targetKey(s.target), s.period_type, s.period_start),
    ),
  );

/** Versions by `targetKey` of their target. */
export const byTarget = (
  versions: ReportVersion[],
): Map<string, ReportVersion[]> => {
  const result = new Map<string, ReportVersion[]>();
  for (const v of versions) {
    const key = targetKey(v.target);
    const own = result.get(key) ?? [];
    own.push(v);
    result.set(key, own);
  }
  return result;
};

/**
 * The chain period before the one starting at `start`, of any type: the
 * period of the version in force the day before, provided it ends exactly on
 * `start` and carries no stop. `own` are the versions of the target `key`.
 */
function previousPeriod(
  key: string,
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
  if (stopped.has(periodKey(key, version.period_type, periodStart))) {
    return undefined;
  }
  return { period_start: periodStart, version };
}

/**
 * Chain periods of each limit target, by `targetKey`, from its first period
 * up to `start`, in ascending order; earlier periods may be of other types.
 * Only targets with a version of `type` in `start` get a key. A stop on period P ends the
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
  for (const [key, own] of byTarget(versions)) {
    const head = own.find((v) => v.period_type === type && covers(v, start));
    if (!head) continue;
    const chain: ChainPeriod[] = [];
    let p: ChainPeriod | undefined = { period_start: start, version: head };
    while (p) {
      chain.unshift(p);
      p = previousPeriod(key, p.period_start, own, stopped);
    }
    chains.set(key, chain);
  }
  return chains;
}

/**
 * The period `period`'s remainder would carry into, ignoring stops: the
 * period of the version in force on its end, unless its own version closes
 * before that end. `versions` are the target's versions of all types.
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
