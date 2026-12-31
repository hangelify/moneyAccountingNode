import type { EntityManager } from '@mikro-orm/core';

/** SQL: the user has not said that `a` and `b` are two purchases. */
export const isNotDismissed = (a: string, b: string): string => `not exists (
            select 1 from bill_duplicate_dismissals d
             where d.bill_id = least(${a}, ${b})
               and d.other_bill_id = greatest(${a}, ${b}))`;

/**
 * Keeps the bills of each pair apart: they stop being suggested as
 * duplicates. In the transaction of `em`, when it has one. Idempotent.
 */
export async function dismissPairs(
  em: EntityManager,
  by: { householdId: string; userId: string },
  pairs: [string, string][],
): Promise<void> {
  if (pairs.length === 0) return;
  await em.getConnection().execute(
    `INSERT INTO bill_duplicate_dismissals
            (household_id, bill_id, other_bill_id, dismissed_by_user_id)
     SELECT ?, least(p.a, p.b), greatest(p.a, p.b), ?
       FROM jsonb_to_recordset(?::jsonb) AS p(a uuid, b uuid)
     ON CONFLICT DO NOTHING`,
    [
      by.householdId,
      by.userId,
      JSON.stringify(pairs.map(([a, b]) => ({ a, b }))),
    ],
    'run',
    em.getTransactionContext(),
  );
}
