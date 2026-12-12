// The one rule of which limit a bill line counts against in a period
// (HAN-196), shared by the limits report and the outside-limits list
// (HAN-155), so they can never disagree on which lines are "other".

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
 * `EXISTS` a limit version of the household on `column` = `value` (both
 * code, never input) overlapping `[p.p_from, p.p_to)`, of any period type.
 */
const limitedIn = (column: 'category_id' | 'group_id', value: string): string =>
  `EXISTS (SELECT 1 FROM category_limits cl
           WHERE  cl.household_id = ? AND cl.${column} = ${value}
             AND  cl.effective_from < p.p_to
             AND  (cl.effective_to IS NULL OR cl.effective_to > p.p_from))`;

/**
 * The limit a bill line `line` (a code alias, never input) counts against in
 * the period `[from, to)` (date expressions), as text: `'group:<id>'` or
 * `'category:<id>'`; NULL when none ("other spending"). The one rule
 * (HAN-196), each step needing a limit in the period:
 *
 * 1. the manual group of the line (`bill_sub_categories.group_id`);
 * 2. else the category of the line;
 * 3. else the group of the line: the manual one, else the category's.
 *
 * So a manual group without a limit hides the group of the category. Groups
 * are read as they are now, for past periods too.
 */
export function lineTargetSql(
  line: string,
  householdId: string,
  period: { from: SqlFragment; to: SqlFragment },
): SqlFragment {
  return {
    sql: `(SELECT CASE
             WHEN ${line}.group_id IS NOT NULL
                  AND ${limitedIn('group_id', `${line}.group_id`)}
               THEN 'group:' || ${line}.group_id
             WHEN ${line}.category_id IS NOT NULL
                  AND ${limitedIn('category_id', `${line}.category_id`)}
               THEN 'category:' || ${line}.category_id
             WHEN p.g IS NOT NULL AND ${limitedIn('group_id', 'p.g')}
               THEN 'group:' || p.g
           END
           FROM (SELECT ${period.from.sql} AS p_from, ${period.to.sql} AS p_to,
                        coalesce(${line}.group_id,
                                 (SELECT c.group_id FROM categories c
                                  WHERE  c.id = ${line}.category_id)) AS g) p)`,
    params: [
      householdId,
      householdId,
      householdId,
      ...period.from.params,
      ...period.to.params,
    ],
  };
}

/** True for a bill line `line` with no limit to count against in `[start, end)`. */
export function outsideLimitsLine(
  line: string,
  householdId: string,
  range: { start: string; end: string },
): SqlFragment {
  const target = lineTargetSql(line, householdId, {
    from: { sql: '?::date', params: [range.start] },
    to: { sql: '?::date', params: [range.end] },
  });
  return { sql: `(${target.sql} IS NULL)`, params: target.params };
}
