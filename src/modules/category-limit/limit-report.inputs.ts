import { Currency } from '../../types/currency.enum';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import { limitPeriodEnd } from '../../common/utils/period-range';
import type { ChainPeriod, ReportTargetInfo } from './limit-report';
import type { BaseLimitKey, VersionRow } from './limit-report.queries';
import { targetKey } from './limit-target';

// What the limits report (HAN-25) derives from its chains before and after
// reading: spending ranges, base limits to convert, target info. Pure.

/**
 * The range to read spending of, per period type of the chains: from the
 * earliest start to the latest end of its periods. The report type always
 * covers at least `[start, end)`, for the facts and `other_spent`.
 */
export function spentRanges(
  type: LimitPeriodType,
  range: { start: string; end: string },
  chains: Map<string, ChainPeriod[]>,
): Map<LimitPeriodType, { start: string; end: string }> {
  const ranges = new Map([[type, { ...range }]]);
  for (const p of [...chains.values()].flat()) {
    const periodType = p.version.period_type;
    const end = limitPeriodEnd(periodType, p.period_start);
    const r = ranges.get(periodType);
    if (!r) {
      ranges.set(periodType, { start: p.period_start, end });
      continue;
    }
    if (p.period_start < r.start) r.start = p.period_start;
    if (end > r.end) r.end = end;
  }
  return ranges;
}

const baseKey = (p: ChainPeriod): string => `${p.version.id}|${p.period_start}`;

/** Chain periods whose version is not in the household currency. */
export function foreignBaseLimits(
  chains: Map<string, ChainPeriod[]>,
  currency: Currency,
  today: string,
): BaseLimitKey[] {
  return [...chains.values()].flat().flatMap((p) =>
    p.version.currency === currency
      ? []
      : [
          {
            key: baseKey(p),
            amount: p.version.amount,
            currency: p.version.currency,
            // A future period converts at today's rate.
            day: p.period_start < today ? p.period_start : today,
          },
        ],
  );
}

/** Base limits in household currency; null when no rate is saved. */
export function baseLimits(
  chains: Map<string, ChainPeriod[]>,
  currency: Currency,
  converted: Map<string, string | null>,
): Map<string, string | null> {
  const result = new Map<string, string | null>();
  for (const p of [...chains.values()].flat()) {
    const key = baseKey(p);
    result.set(
      key,
      p.version.currency === currency
        ? p.version.amount
        : (converted.get(key) ?? null),
    );
  }
  return result;
}

export function targetInfo(
  versions: VersionRow[],
): Map<string, ReportTargetInfo> {
  return new Map(
    versions.map((v) => [
      targetKey(v.target),
      { target: v.target, name: v.name, archived: v.archived },
    ]),
  );
}
