import type { Connection } from '@mikro-orm/core';
import { todayIsoDate } from '../../common/utils/calendar-date';
import {
  limitPeriodEnd,
  limitPeriodStart,
} from '../../common/utils/period-range';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import { LIST_COLUMNS, type ListRow, type ListWhere } from './bill-list-query';
import { householdConversionJoin } from './household-conversion';
import {
  lineTargetSql,
  outsideLimitsLine,
  type SqlFragment,
} from './limited-categories';

// SQL reads of the sliced bill lists (HAN-149, HAN-155, HAN-198): the bills
// with a line in a slice, each whole with the slice's contribution, and the
// slice total. A slice is a predicate on a bill line, so the category, the
// group and the outside-limits lists share one total, rounded one way.

/** The household and a limit period `[start, end)`. */
export interface LinePeriod {
  householdId: string;
  start: string;
  end: string;
}

/** The limit period of `type` holding `date` (default: today, UTC). */
export function limitPeriod(
  householdId: string,
  type: LimitPeriodType,
  date: string | undefined,
  now: Date,
): LinePeriod & { type: LimitPeriodType } {
  const day = date ?? todayIsoDate(now);
  return {
    householdId,
    type,
    start: limitPeriodStart(type, day),
    end: limitPeriodEnd(type, day),
  };
}

/** A predicate on the bill line aliased `line` (a code alias, never input). */
export type LineSlice = (line: string) => SqlFragment;

/** Lines in the category. */
export const categoryLines =
  (categoryId: string): LineSlice =>
  (line) => ({ sql: `${line}.category_id = ?`, params: [categoryId] });

const targetOf = (line: string, p: LinePeriod): SqlFragment =>
  lineTargetSql(line, p.householdId, {
    from: { sql: '?::date', params: [p.start] },
    to: { sql: '?::date', params: [p.end] },
  });

/** Lines counting against the limit `target` in the period (HAN-196). */
export const targetLines =
  (
    p: LinePeriod,
    target: `category:${string}` | `group:${string}`,
  ): LineSlice =>
  (line) => {
    const t = targetOf(line, p);
    return { sql: `(${t.sql}) = ?`, params: [...t.params, target] };
  };

/** Lines with no limit to count against in the period. */
export const outsideLines =
  (p: LinePeriod): LineSlice =>
  (line) =>
    outsideLimitsLine(line, p.householdId, { start: p.start, end: p.end });

/** The slice narrowed to lines of the category, or without one (`null`). */
export const andCategory =
  (slice: LineSlice, categoryId: string | null): LineSlice =>
  (line) => {
    const s = slice(line);
    return categoryId === null
      ? { sql: `(${s.sql}) AND ${line}.category_id IS NULL`, params: s.params }
      : {
          sql: `(${s.sql}) AND ${line}.category_id = ?`,
          params: [...s.params, categoryId],
        };
  };

/** `w` narrowed to bills with a line in the slice. */
export function inSlice(w: ListWhere, slice: LineSlice): ListWhere {
  const s = slice('sl');
  return {
    where: `${w.where}
           AND  EXISTS (SELECT 1 FROM bill_sub_categories sl
                        WHERE sl.bill_id = b.id AND ${s.sql})`,
    params: [...w.params, ...s.params],
  };
}

/** `w` narrowed to the bill days of `[start, end)`. */
export function inPeriod(
  w: ListWhere,
  p: { start: string; end: string },
): ListWhere {
  return {
    where: `${w.where}
           AND  b.bill_date >= ? AND b.bill_date < ?`,
    params: [...w.params, p.start, p.end],
  };
}

export async function countBills(
  conn: Connection,
  w: ListWhere,
): Promise<number> {
  const rows = (await conn.execute(
    `SELECT COUNT(*) AS count
     FROM   bills b
     LEFT   JOIN markets m ON m.id = b.market_id
     WHERE  ${w.where}`,
    w.params,
  )) as { count: string }[];
  return Number(rows[0]?.count ?? 0);
}

/**
 * The slice's lines over every bill of `w`, converted and rounded per
 * (category, sub-category) as `fetchSpent` of the limits report does, and the
 * number of those lines without a rate (left out of the total).
 */
export async function readSliceTotal(
  conn: Connection,
  scope: { source: string },
  slice: LineSlice,
  w: ListWhere,
): Promise<{ total: number; unconverted_lines: number }> {
  const l = slice('l');
  const rows = (await conn.execute(
    `SELECT COALESCE(SUM(g.total), 0)::text AS total,
            COALESCE(SUM(g.unconverted), 0)::int AS unconverted_lines
     FROM  (SELECT ROUND(SUM(l.amount * fx.factor), 2) AS total,
                   COUNT(*) FILTER (WHERE fx.factor IS NULL) AS unconverted
            FROM   bills b
            ${householdConversionJoin('b')}
            LEFT   JOIN markets m ON m.id = b.market_id
            JOIN   bill_sub_categories l ON l.bill_id = b.id AND ${l.sql}
            WHERE  ${w.where}
            GROUP  BY l.category_id, l.sub_category_id) g`,
    [scope.source, scope.source, ...l.params, ...w.params],
  )) as { total: string; unconverted_lines: number }[];
  return {
    total: Number(rows[0]?.total ?? 0),
    unconverted_lines: rows[0]?.unconverted_lines ?? 0,
  };
}

export type SlicePageRow = ListRow & { slice_amount: string | null };

/** One page of `w`, newest first, with each bill's slice contribution. */
export function readSlicePage(
  conn: Connection,
  scope: {
    source: string;
    itemTolerance: number;
    limit: number;
    offset: number;
  },
  slice: LineSlice,
  w: ListWhere,
): Promise<SlicePageRow[]> {
  const line = slice('bill_sub_categories');
  return conn.execute(
    `SELECT ${LIST_COLUMNS},
            ROUND(i.in_slice * fx.factor, 2)::text AS slice_amount
     FROM   bills b
     ${householdConversionJoin('b')}
     -- A deleted market still shows on its bills, as history.
     LEFT   JOIN markets m ON m.id = b.market_id
     CROSS  JOIN LATERAL (
              SELECT coalesce(sum(amount), 0) AS total, count(*) AS count,
                     sum(amount) FILTER (WHERE ${line.sql}) AS in_slice
              FROM   bill_sub_categories
              WHERE  bill_id = b.id
            ) i
     WHERE  ${w.where}
     ORDER  BY b.bill_date DESC, b.created_at DESC, b.id DESC
     LIMIT  ? OFFSET ?`,
    [
      scope.itemTolerance,
      scope.source,
      scope.source,
      ...line.params,
      ...w.params,
      scope.limit,
      scope.offset,
    ],
  ) as Promise<SlicePageRow[]>;
}
