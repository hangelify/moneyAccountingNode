import type { Connection } from '@mikro-orm/core';
import { Currency } from '../../types/currency.enum';
import { LIST_COLUMNS, type ListRow, type ListWhere } from './bill-list-query';
import { householdConversionJoin } from './household-conversion';
import { outsideLimitsLine, type SqlFragment } from './limited-categories';

// SQL reads of the bills outside limits of a period (HAN-155). `w` is the
// list WHERE, already narrowed by `withOutsideLine`.

/** The household and the limit period `[start, end)`. */
export interface OutsideScope {
  householdId: string;
  start: string;
  end: string;
}

const outside = (line: string, s: OutsideScope): SqlFragment =>
  outsideLimitsLine(line, s.householdId, { start: s.start, end: s.end });

/** `w` narrowed to the period and to bills with a line outside limits. */
export function withOutsideLine(w: ListWhere, s: OutsideScope): ListWhere {
  const o = outside('o', s);
  return {
    where: `${w.where}
           AND  b.bill_date >= ? AND b.bill_date < ?
           AND  EXISTS (SELECT 1 FROM bill_sub_categories o
                        WHERE o.bill_id = b.id AND ${o.sql})`,
    params: [...w.params, s.start, s.end, ...o.params],
  };
}

/**
 * The lines outside limits over every bill of `w`, converted and rounded per
 * (category, sub-category) as `fetchSpent` of the limits report does, and the
 * number of those lines without a rate (left out of the total).
 */
export async function readOtherTotal(
  conn: Connection,
  scope: OutsideScope & { source: string },
  w: ListWhere,
): Promise<{ total: number; unconverted_lines: number }> {
  const l = outside('l', scope);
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

export type OtherPageRow = ListRow & { other_amount: string | null };

/** One page of `w`, newest first, with each bill's outside contribution. */
export function readOtherPage(
  conn: Connection,
  scope: OutsideScope & {
    source: string;
    itemTolerance: number;
    limit: number;
    offset: number;
  },
  w: ListWhere,
): Promise<OtherPageRow[]> {
  const line = outside('bill_sub_categories', scope);
  return conn.execute(
    `SELECT ${LIST_COLUMNS},
            ROUND(i.outside * fx.factor, 2)::text AS other_amount
     FROM   bills b
     ${householdConversionJoin('b')}
     -- A deleted market still shows on its bills, as history.
     LEFT   JOIN markets m ON m.id = b.market_id
     CROSS  JOIN LATERAL (
              SELECT coalesce(sum(amount), 0) AS total, count(*) AS count,
                     sum(amount) FILTER (WHERE ${line.sql}) AS outside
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
  ) as Promise<OtherPageRow[]>;
}

export async function readHouseholdCurrency(
  conn: Connection,
  householdId: string,
): Promise<Currency> {
  const rows = (await conn.execute(
    `SELECT currency FROM households WHERE id = ?`,
    [householdId],
  )) as { currency: Currency }[];
  const row = rows[0];
  if (!row) throw new Error(`Household ${householdId} not found`);
  return row.currency;
}
