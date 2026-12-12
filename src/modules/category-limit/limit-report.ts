import { Currency } from '../../types/currency.enum';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import type { UnconvertedDto } from '../bill';
import {
  type LimitTarget,
  type NamedLimitTarget,
  targetKey,
} from './limit-target';
import {
  byTarget,
  type CarryStop,
  type ChainPeriod,
  type LimitPeriodRef,
  nextPeriod,
  periodKey,
  refOf,
  type ReportVersion,
  stopKeys,
} from './limit-chain';

import type {
  LimitReport,
  LimitReportCategory,
  LimitReportGroup,
  LimitReportGroupCategory,
  LimitReportTotal,
  LimitRowFigures,
} from './limit-report.types';

export { chainPeriods, nextPeriod } from './limit-chain';
export type {
  LimitReport,
  LimitReportCategory,
  LimitReportGroup,
  LimitReportGroupCategory,
  LimitReportTotal,
  LimitRowFigures,
} from './limit-report.types';
export type {
  CarryStop,
  ChainPeriod,
  LimitPeriodRef,
  ReportVersion,
} from './limit-chain';

/** What the report shows of a limit target. */
export interface ReportTargetInfo {
  target: LimitTarget;
  name: string;
  /** A deleted category; groups are never archived (deleted ones are left out). */
  archived: boolean;
}

/**
 * One aggregate row: spending of a (limit target, category, sub-category,
 * period) bucket; `target` null = "other spending".
 */
export interface SpentRow {
  target: LimitTarget | null;
  /** Category of the lines; null for lines without one. */
  category_id: string | null;
  category_name: string | null;
  /** True when the category is deleted. */
  category_archived: boolean;
  bucket: string;
  /** Period type the bucket is a period of. */
  period_type: LimitPeriodType;
  /** Decimal string in household currency, already rounded to cents. */
  total: string;
  unconverted_lines: number;
}

export interface LimitReportInput {
  type: LimitPeriodType;
  start: string;
  end: string;
  currency: Currency;
  chains: Map<string, ChainPeriod[]>;
  /** All versions as read, of every type (for `carries_to`). */
  versions: ReportVersion[];
  /** By `targetKey`. */
  targets: Map<string, ReportTargetInfo>;
  /** Base limit in household currency per `${version.id}|${period_start}`; null = no rate. */
  baseLimits: Map<string, string | null>;
  /** Buckets of every chain type in `[chainStart, end)`. */
  spent: SpentRow[];
  stops: CarryStop[];
  unconverted: UnconvertedDto[];
}

const key = (a: string, b: string): string => `${a}|${b}`;
const toCents = (v: string): number => Math.round(Number(v) * 100);
const fromCents = (c: number): number => c / 100;

interface PeriodFact {
  spent: number;
  unconverted: number;
}

const NO_FACT: PeriodFact = { spent: 0, unconverted: 0 };

/**
 * Spending in cents and unconverted lines per `periodKey` of a bucket, of the
 * lines counting against a limit.
 */
function periodFacts(rows: SpentRow[]): Map<string, PeriodFact> {
  const facts = new Map<string, PeriodFact>();
  for (const row of rows) {
    if (!row.target) continue;
    const k = periodKey(targetKey(row.target), row.period_type, row.bucket);
    const fact = facts.get(k) ?? { spent: 0, unconverted: 0 };
    fact.spent += toCents(row.total);
    fact.unconverted += row.unconverted_lines;
    facts.set(k, fact);
  }
  return facts;
}

/** The report period of a chain, in cents. */
interface Folded {
  last: ChainPeriod;
  base: number | null;
  carriedIn: number;
  fact: PeriodFact;
  incomplete: boolean;
  carriedFrom: LimitPeriodRef | null;
}

interface FoldContext {
  baseLimits: Map<string, string | null>;
  facts: Map<string, PeriodFact>;
  stopped: Set<string>;
}

/** Base limit of a chain period in cents; a missing entry counts as no rate. */
function baseOf(ctx: FoldContext, p: ChainPeriod): number | null {
  const base = ctx.baseLimits.get(key(p.version.id, p.period_start));
  return base == null ? null : toCents(base);
}

const factOf = (ctx: FoldContext, key: string, p: ChainPeriod): PeriodFact =>
  ctx.facts.get(periodKey(key, p.version.period_type, p.period_start)) ??
  NO_FACT;

/** Walks the chain carrying each period's remainder into the next one. */
function foldChain(
  key: string,
  chain: ChainPeriod[],
  ctx: FoldContext,
): Folded {
  let carry = 0;
  let incomplete = false;
  for (const p of chain.slice(0, -1)) {
    const base = baseOf(ctx, p);
    const fact = factOf(ctx, key, p);
    // No stop check: `chainPeriods` ends the chain right after a stopped
    // period, so only the last period can be stopped.
    carry = base === null ? 0 : base + carry - fact.spent;
    incomplete ||= base === null || fact.unconverted > 0;
  }
  const last = chain.at(-1);
  if (!last) throw new Error(`Empty limit chain for ${key}`);
  const previous = chain.at(-2);
  return {
    last,
    base: baseOf(ctx, last),
    carriedIn: carry,
    fact: factOf(ctx, key, last),
    incomplete,
    carriedFrom: previous ? refOf(previous) : null,
  };
}

/** `spent / limit` in percent with 2 decimals; null unless the limit is positive. */
const percentOf = (spent: number, limit: number | null): number | null =>
  limit === null || limit <= 0
    ? null
    : Math.round((spent / limit) * 10000) / 100;

const centsOrNull = (c: number | null): number | null =>
  c === null ? null : fromCents(c);

function figuresOf(
  folded: Folded,
  carryOver: boolean,
  carriesTo: LimitPeriodRef | null,
): LimitRowFigures {
  const { last, base, carriedIn, fact } = folded;
  const { version } = last;
  const limit = base === null ? null : base + carriedIn;
  return {
    limit_id: version.id,
    limit_amount: Number(version.amount),
    limit_currency: version.currency,
    base_limit: centsOrNull(base),
    carried_in: fromCents(carriedIn),
    limit: centsOrNull(limit),
    spent: fromCents(fact.spent),
    remaining: centsOrNull(limit === null ? null : limit - fact.spent),
    percent: percentOf(fact.spent, limit),
    carry_over: carryOver,
    carry_incomplete: folded.incomplete,
    unconverted_lines: fact.unconverted,
    carries_to: carriesTo,
    carried_from: folded.carriedFrom,
  };
}

/** The report period's spending of group `groupId` by category of the line. */
function groupBreakdown(
  input: LimitReportInput,
  groupId: string,
): LimitReportGroupCategory[] {
  const byCategory = new Map<
    string | null,
    { row: SpentRow; cents: number; unconverted: number }
  >();
  for (const row of input.spent) {
    if (
      row.period_type !== input.type ||
      row.bucket !== input.start ||
      row.target?.type !== 'group' ||
      row.target.id !== groupId
    ) {
      continue;
    }
    const sum = byCategory.get(row.category_id) ?? {
      row,
      cents: 0,
      unconverted: 0,
    };
    sum.cents += toCents(row.total);
    sum.unconverted += row.unconverted_lines;
    byCategory.set(row.category_id, sum);
  }
  return [...byCategory.values()]
    .sort(
      (a, b) =>
        Number(a.row.category_id === null) -
          Number(b.row.category_id === null) ||
        b.cents - a.cents ||
        (a.row.category_name ?? '').localeCompare(b.row.category_name ?? ''),
    )
    .map(({ row, cents, unconverted }) => ({
      category_id: row.category_id,
      category_name: row.category_name,
      category_archived: row.category_archived,
      spent: fromCents(cents),
      unconverted_lines: unconverted,
    }));
}

/** Totals over the rows with a convertible base limit. */
function totalOf(rows: LimitRowFigures[]): LimitReportTotal {
  const counted = rows.filter((r) => r.base_limit !== null);
  const sum = (pick: (r: LimitRowFigures) => number): number =>
    counted.reduce((acc, r) => acc + Math.round(pick(r) * 100), 0);
  const base = sum((r) => r.base_limit ?? 0);
  const carriedIn = sum((r) => r.carried_in);
  const spent = sum((r) => r.spent);
  return {
    base_limit: fromCents(base),
    carried_in: fromCents(carriedIn),
    limit: fromCents(base + carriedIn),
    spent: fromCents(spent),
    remaining: fromCents(base + carriedIn - spent),
    percent: percentOf(spent, base + carriedIn),
  };
}

/** Spending in `start` of lines with no limit to count against. */
function otherSpent(input: LimitReportInput): number {
  const cents = input.spent
    .filter(
      (r) =>
        r.period_type === input.type &&
        r.bucket === input.start &&
        r.target === null,
    )
    .reduce((acc, r) => acc + toCents(r.total), 0);
  return fromCents(cents);
}

const byNameThenId = (
  a: { target: NamedLimitTarget },
  b: { target: NamedLimitTarget },
): number =>
  a.target.name.localeCompare(b.target.name) ||
  a.target.id.localeCompare(b.target.id);

/** Folds versions, stops and spending into the report of period `start`. */
export function buildLimitReport(input: LimitReportInput): LimitReport {
  const ctx: FoldContext = {
    baseLimits: input.baseLimits,
    facts: periodFacts(input.spent),
    stopped: stopKeys(input.stops),
  };

  const versions = byTarget(input.versions);

  const categories: LimitReportCategory[] = [];
  const groups: LimitReportGroup[] = [];
  for (const [key, chain] of input.chains) {
    const info = input.targets.get(key);
    if (!info) throw new Error(`No target info for ${key}`);
    const folded = foldChain(key, chain, ctx);
    const figures = figuresOf(
      folded,
      !ctx.stopped.has(periodKey(key, input.type, input.start)),
      nextPeriod(folded.last, versions.get(key) ?? []),
    );
    const target = { ...info.target, name: info.name };
    if (info.target.type === 'category') {
      categories.push({
        category_id: info.target.id,
        category_name: info.name,
        category_archived: info.archived,
        target,
        ...figures,
      });
    } else {
      groups.push({
        target,
        ...figures,
        categories: groupBreakdown(input, info.target.id),
      });
    }
  }
  categories.sort(byNameThenId);
  groups.sort(byNameThenId);

  return {
    period_type: input.type,
    start: input.start,
    end: input.end,
    currency: input.currency,
    categories,
    groups,
    total: totalOf([...categories, ...groups]),
    other_spent: otherSpent(input),
    unconverted: input.unconverted,
  };
}
