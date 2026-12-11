// The one definition of "a category with a limit in the period", shared by
// the limits report (`other_spent`) and the outside-limits list (HAN-155), so
// the two can never disagree on which lines are "other".

/** A piece of SQL with its `?` parameters, in order. */
export interface SqlFragment {
  sql: string;
  params: unknown[];
}

/**
 * `SELECT category_id` of the household's categories with a limit version of
 * any period type overlapping `[start, end)`; rows may repeat. Limits of
 * groups have no category and are left out until HAN-196 counts them.
 */
export function limitedCategoryIdsSql(
  householdId: string,
  range: { start: string; end: string },
): SqlFragment {
  return {
    sql: `SELECT category_id
          FROM   category_limits
          WHERE  household_id = ? AND category_id IS NOT NULL
            AND  effective_from < ?
            AND  (effective_to IS NULL OR effective_to > ?)`,
    params: [householdId, range.end, range.start],
  };
}

/**
 * True for a bill line `line` (a code alias, never input) outside limits in
 * `[start, end)`: no category, or a category without a limit in the period.
 * `limitedCategoryIdsSql` returns no nulls, so `NOT IN` is safe.
 */
export function outsideLimitsLine(
  line: string,
  householdId: string,
  range: { start: string; end: string },
): SqlFragment {
  const limited = limitedCategoryIdsSql(householdId, range);
  return {
    sql: `(${line}.category_id IS NULL OR ${line}.category_id NOT IN (${limited.sql}))`,
    params: limited.params,
  };
}
