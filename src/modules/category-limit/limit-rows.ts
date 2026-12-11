import { EntityManager } from '@mikro-orm/core';
import { CategoryLimit } from '../../entities/category-limit.entity';
import { decimalToNumber } from '../../common/utils/money.util';
import { endVersionsAt, LimitPlan, LimitVersion } from './limit-versions';

// Limit versions as rows of `category_limits`.

export const toVersion = (row: CategoryLimit): LimitVersion => ({
  id: row.id,
  period_type: row.period_type,
  amount: decimalToNumber(row.amount),
  currency: row.currency,
  effective_from: row.effective_from,
  effective_to: row.effective_to,
});

/** Deletes, then closes; returns the rows left. */
async function endPlanned(
  tx: EntityManager,
  rows: CategoryLimit[],
  ends: Pick<LimitPlan, 'delete' | 'update'>,
): Promise<CategoryLimit[]> {
  const deleted = new Set(ends.delete);
  const kept = rows.filter((r) => !deleted.has(r.id));
  if (deleted.size > 0) {
    rows.filter((r) => deleted.has(r.id)).forEach((r) => tx.remove(r));
    await tx.flush();
  }
  if (ends.update.length > 0) {
    const closeAt = new Map(ends.update.map((u) => [u.id, u.effective_to]));
    for (const r of kept) r.effective_to = closeAt.get(r.id) ?? r.effective_to;
    await tx.flush();
  }
  return kept;
}

/**
 * Writes the plan as delete, then close, then insert, flushing after each,
 * so the one-open-version index holds after every statement. Returns the
 * versions left, the inserted one last.
 */
export async function applyPlan(
  tx: EntityManager,
  rows: CategoryLimit[],
  plan: LimitPlan,
  newRow: () => CategoryLimit,
): Promise<CategoryLimit[]> {
  const kept = await endPlanned(tx, rows, plan);
  if (!plan.insert) return kept;
  const inserted = Object.assign(newRow(), plan.insert);
  tx.persist(inserted);
  await tx.flush();
  return [...kept, inserted];
}

/** Ends the versions, of any targets, on `start` (see `endVersionsAt`). */
export async function endRows(
  tx: EntityManager,
  rows: CategoryLimit[],
  start: string,
): Promise<void> {
  await endPlanned(tx, rows, endVersionsAt(rows.map(toVersion), start));
}
