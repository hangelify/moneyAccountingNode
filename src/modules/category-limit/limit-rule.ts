// A limit is set either on a group of categories or on the categories in it,
// never on both (HAN-169): one expense must not count against two limits.

import { ConflictException, HttpStatus } from '@nestjs/common';
import { EntityManager, FilterQuery } from '@mikro-orm/core';
import { Category } from '../../entities/category.entity';
import { CategoryLimit } from '../../entities/category-limit.entity';
import { limitPeriodStart } from '../../common/utils/period-range';
import { toCategoryLimitDto } from './category-limit-mapper';
import { endRows } from './limit-rows';
import {
  LimitScope,
  lockCategories,
  LockedTarget,
  lockTarget,
} from './limit-target';

/** Why a write is refused, for the client to act on. */
export type LimitConflictReason =
  | 'group_has_category_limits'
  | 'category_in_limited_group'
  | 'move_conflicts_with_group_limit';

const MESSAGES: Record<LimitConflictReason, string> = {
  group_has_category_limits: 'Categories of the group have limits',
  category_in_limited_group: 'The group of the category has a limit',
  move_conflicts_with_group_limit:
    'Categories with a limit cannot join a group with a limit',
};

/**
 * Serialises, for one household, the writes the rule depends on: setting a
 * limit and changing which categories a group has. So neither the groups nor
 * the limits change between the check and the write. Taken before any row
 * lock; released when `tx`'s transaction ends.
 */
export async function lockHouseholdLimits(
  tx: EntityManager,
  householdId: string,
): Promise<void> {
  await tx
    .getConnection()
    .execute(
      `select pg_advisory_xact_lock(hashtext('household-limits:' || ?))`,
      [householdId],
      'all',
      tx.getTransactionContext(),
    );
}

/**
 * Locks for setting a limit on the target: the household's limits, the live
 * group of a category, the target itself (else 404). A group delete and a
 * move lock the group before its categories too; the other order could
 * deadlock with them.
 */
export async function lockForSet(
  tx: EntityManager,
  scope: LimitScope,
): Promise<LockedTarget> {
  await lockHouseholdLimits(tx, scope.householdId);
  if (scope.target.type === 'category') {
    await tx.getConnection().execute(
      `select g.id from category_groups g
       join   categories c on c.group_id = g.id
       where  c.id = ? and c.household_id = ? and g.deleted_at is null
       for update of g`,
      [scope.target.id, scope.householdId],
      'all',
      tx.getTransactionContext(),
    );
  }
  return lockTarget(tx, scope);
}

/**
 * Ends the limits in the way of a limit starting on `start` when `replaceIds`
 * names all of them, else refuses with 409. For a group these are the limits
 * of its live categories, for a category the limit of its live group; a
 * version that ended by `start` is not in the way. `locked` comes from
 * `lockForSet`.
 */
export async function settleSetConflicts(
  tx: EntityManager,
  locked: LockedTarget,
  start: string,
  replaceIds: string[],
): Promise<void> {
  if ('group' in locked) {
    const members = { group: locked.group.id, deleted_at: null };
    const categories = await tx.find(Category, members, { fields: ['id'] });
    await lockCategories(
      tx,
      categories.map((c) => c.id),
    );
    const rows = await versionsAfter(tx, start, { category: members });
    await replaceOrRefuse(tx, rows, {
      reason: 'group_has_category_limits',
      start,
      replaceIds,
    });
    return;
  }
  if (!locked.category.group) return;
  const rows = await versionsAfter(tx, start, {
    group: { id: locked.category.group.id, deleted_at: null },
  });
  await replaceOrRefuse(tx, rows, {
    reason: 'category_in_limited_group',
    start,
    replaceIds,
  });
}

/** Categories about to join a group; none of them is in it yet. */
export interface GroupMove {
  groupId: string;
  categoryIds: string[];
  /** `YYYY-MM-DD` day of the move; what ended before it is not checked. */
  today: string;
}

/**
 * The rule for a move: when the group and some of the categories have limits
 * in force today, ends those categories' limits at the start of the group
 * limit's current period if `replaceIds` names all of them, else refuses with
 * 409. The caller holds `lockHouseholdLimits` and has locked the group, then
 * the categories.
 */
export async function settleMoveConflicts(
  tx: EntityManager,
  { groupId, categoryIds, today }: GroupMove,
  replaceIds: string[],
): Promise<void> {
  const ofGroup = (await versionsAfter(tx, today, { group: groupId }))[0];
  if (!ofGroup) return;
  // Every version starts on a period start, so none starts after today.
  const limited = await versionsAfter(tx, today, {
    category: { $in: categoryIds },
  });
  if (limited.length === 0) return;
  const start = limitPeriodStart(ofGroup.period_type, today);
  const rows = await versionsAfter(tx, start, {
    category: { $in: limited.flatMap((l) => l.category?.id ?? []) },
  });
  await replaceOrRefuse(tx, rows, {
    reason: 'move_conflicts_with_group_limit',
    start,
    replaceIds,
  });
}

/** Versions in force on `day` or later, by target name, then oldest first. */
function versionsAfter(
  tx: EntityManager,
  day: string,
  where: FilterQuery<CategoryLimit>,
): Promise<CategoryLimit[]> {
  return tx.find(
    CategoryLimit,
    {
      $and: [
        where,
        { $or: [{ effective_to: null }, { effective_to: { $gt: day } }] },
      ],
    },
    {
      populate: ['category', 'group'],
      orderBy: [
        { category: { name: 'asc', id: 'asc' } },
        { effective_from: 'asc' },
      ],
      refresh: true,
    },
  );
}

/** Ends `rows` on `start` if the client confirmed every one; else 409. */
async function replaceOrRefuse(
  tx: EntityManager,
  rows: CategoryLimit[],
  opts: { reason: LimitConflictReason; start: string; replaceIds: string[] },
): Promise<void> {
  // The database answers lower-case ids.
  const confirmed = new Set(opts.replaceIds.map((id) => id.toLowerCase()));
  if (rows.some((r) => !confirmed.has(r.id))) {
    throw new ConflictException({
      statusCode: HttpStatus.CONFLICT,
      message: MESSAGES[opts.reason],
      reason: opts.reason,
      conflicts: rows.map(toCategoryLimitDto),
    });
  }
  await endRows(tx, rows, opts.start);
}
