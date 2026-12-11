import { Currency } from '../../types/currency.enum';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import {
  addDays,
  limitPeriodEnd,
  limitPeriodStart,
} from '../../common/utils/period-range';

export interface LimitVersion {
  id: string;
  period_type: LimitPeriodType;
  amount: number;
  currency: Currency;
  effective_from: string;
  effective_to: string | null;
}

export type LimitChange =
  | {
      kind: 'set';
      period_type: LimitPeriodType;
      amount: number;
      currency: Currency;
    }
  | { kind: 'remove' };

export interface LimitPlan {
  delete: string[];
  update: { id: string; effective_to: string }[];
  insert: Omit<LimitVersion, 'id'> | null;
  /** Nothing to write: a `set` equal to the open version starting at S. */
  unchanged: boolean;
}

const UNCHANGED: LimitPlan = {
  delete: [],
  update: [],
  insert: null,
  unchanged: true,
};

/**
 * What ends every version on `start`: the ones starting on it or later go,
 * the ones in force across it are closed there, older ones stay.
 */
export function endVersionsAt(
  versions: LimitVersion[],
  start: string,
): Pick<LimitPlan, 'delete' | 'update'> {
  return {
    delete: versions.filter((x) => x.effective_from >= start).map((x) => x.id),
    update: versions
      .filter(
        (x) =>
          x.effective_from < start &&
          (x.effective_to === null || x.effective_to > start),
      )
      .map((x) => ({ id: x.id, effective_to: start })),
  };
}

/**
 * Pure planner for a limit change; the service applies the plan in a locked
 * transaction. `versions`: the category's versions with `effective_to` null or
 * after the change's start; the caller also passes versions ending on the
 * current year's start, which the planner ignores.
 */
export function planLimitChange(
  versions: LimitVersion[],
  change: LimitChange,
  today: string,
): LimitPlan {
  const open = versions.find((x) => x.effective_to === null);

  if (change.kind === 'remove') {
    if (!open) return { ...UNCHANGED, delete: [], update: [] };
    return {
      delete: [],
      update: [
        { id: open.id, effective_to: limitPeriodEnd(open.period_type, today) },
      ],
      insert: null,
      unchanged: false,
    };
  }

  const start = limitPeriodStart(change.period_type, today);
  if (
    open?.period_type === change.period_type &&
    open.amount === change.amount &&
    open.currency === change.currency &&
    open.effective_from === start
  ) {
    return { ...UNCHANGED, delete: [], update: [] };
  }

  return {
    ...endVersionsAt(versions, start),
    insert: {
      period_type: change.period_type,
      amount: change.amount,
      currency: change.currency,
      effective_from: start,
      effective_to: null,
    },
    unchanged: false,
  };
}

/** A "do not carry over" mark to write: a period of a type. */
export interface RestartStop {
  period_type: LimitPeriodType;
  /** `YYYY-MM-DD`, the first day of the period. */
  period_start: string;
}

/**
 * The mark a `set` must leave so a limit set after the old one expired
 * starts from zero (HAN-157): when no version covers `today`, the period of
 * the version `u` in force on S − 1 (S: the new version's start) that ends
 * on S. `u` is taken from `versions` (the ones `plan` was made from), not
 * from `plan.update`: after an amount or type change `u` may already end on
 * S, and the plan then leaves it alone. Null when nothing to mark, and when
 * `u` is the latest version, ends exactly on S and today is still in the
 * period after it: no period was missed. Then a version ended by a `DELETE`
 * has its own mark on its last period, so a mark the user removed stays
 * removed, and one ended by a replacement (HAN-169) has none, so going back
 * at once continues its balance.
 */
export function restartStop(
  versions: LimitVersion[],
  plan: LimitPlan,
  today: string,
): RestartStop | null {
  if (!plan.insert) return null;
  const inForceOn =
    (day: string) =>
    (x: LimitVersion): boolean =>
      x.effective_from <= day &&
      (x.effective_to === null || x.effective_to > day);
  if (versions.some(inForceOn(today))) return null;
  const start = plan.insert.effective_from;
  const dayBefore = addDays(start, -1);
  const u = versions.find(inForceOn(dayBefore));
  if (!u) return null;
  const ended = !versions.some((x) => x.effective_from >= start);
  const noneMissed = limitPeriodStart(u.period_type, today) === start;
  if (ended && u.effective_to === start && noneMissed) return null;
  // Overlapping periods break the chain anyway.
  if (limitPeriodEnd(u.period_type, dayBefore) !== start) return null;
  return {
    period_type: u.period_type,
    period_start: limitPeriodStart(u.period_type, dayBefore),
  };
}
