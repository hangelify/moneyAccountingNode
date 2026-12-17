import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { EntityManager } from '@mikro-orm/core';
import { CategoryLimit } from '../../entities/category-limit.entity';
import { Household } from '../../entities/household.entity';
import { User } from '../../entities/user.entity';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import { limitPeriodStart } from '../../common/utils/period-range';
import { deleteCarryStop, insertCarryStop } from './carry-stops';
import {
  LimitScope,
  LimitTarget,
  LockedTarget,
  lockTarget,
  TARGETS,
} from './limit-target';
import { lockForSet, settleSetConflicts } from './limit-rule';
import { applyPlan, toVersion } from './limit-rows';
import { LimitChange, planLimitChange, restartStop } from './limit-versions';

/** What the caller asks for, before the household currency is known. */
export type CategoryLimitChange =
  | Omit<Extract<LimitChange, { kind: 'set' }>, 'currency'>
  | Extract<LimitChange, { kind: 'remove' }>;

export interface WriteCategoryLimitOptions {
  /** Author of an inserted version; null for system writes. */
  userId: string | null;
  /** `YYYY-MM-DD` day the change is made on. */
  today: string;
  /** No open version → `NotFoundException` (PUT, DELETE). */
  requireOpen?: boolean;
  /** An open version → `ConflictException` (POST). */
  forbidOpen?: boolean;
  /** Limits a `set` may end when the rule finds them in its way (HAN-169). */
  replaceLimitIds?: string[];
}

const inForce = (rows: CategoryLimit[], today: string): CategoryLimit | null =>
  rows.find(
    (r) =>
      r.effective_from <= today &&
      (r.effective_to === null || r.effective_to > today),
  ) ?? null;

/** Every version a change made on `today` may touch, oldest first. */
function loadVersions(
  tx: EntityManager,
  target: LockedTarget,
  today: string,
): Promise<CategoryLimit[]> {
  // The earliest start any period type can give: older versions ended
  // before it and are history. One ending exactly on it is still loaded: a
  // limit set after expiry marks its last period (HAN-157).
  const earliestStart = limitPeriodStart(LimitPeriodType.YEARLY, today);
  return tx.find(
    CategoryLimit,
    {
      ...target,
      $or: [{ effective_to: null }, { effective_to: { $gte: earliestStart } }],
    },
    { orderBy: { effective_from: 'asc' }, refresh: true },
  );
}

/**
 * Gives the target's open version, if any, a new id. A client confirms
 * ending limits by their ids (`replace_limit_ids`), so a confirmation given
 * before the limit was removed must not cover it (HAN-247). Runs before the
 * versions are loaded: none is then held under its old id.
 */
async function renewOpenId(
  tx: EntityManager,
  target: LockedTarget,
): Promise<void> {
  await tx.nativeUpdate(
    CategoryLimit,
    { ...target, effective_to: null },
    { id: randomUUID() },
  );
}

/** `change` with the household currency read in this transaction. */
async function withCurrency(
  tx: EntityManager,
  householdId: string,
  change: CategoryLimitChange,
): Promise<LimitChange> {
  if (change.kind === 'remove') return change;
  const household = await tx.findOneOrFail(
    Household,
    { id: householdId },
    { refresh: true },
  );
  return { ...change, currency: household.currency };
}

/**
 * Setting a limit means its current period goes on as usual: drops the
 * "do not carry over" mark a `DELETE` earlier in the same period left there,
 * so the next period inherits its balance (HAN-25). A manual mark on that
 * period is cleared too; an accepted cost of this rare case.
 */
async function clearCarryStop(
  tx: EntityManager,
  scope: LimitScope,
  change: CategoryLimitChange,
  today: string,
): Promise<void> {
  if (change.kind !== 'set') return;
  await deleteCarryStop(tx, {
    ...scope,
    periodType: change.period_type,
    periodStart: limitPeriodStart(change.period_type, today),
  });
}

/** The caller's demand on the open version: 409 or 404 when it is not met. */
function assertOpenAllowed(
  target: LimitTarget,
  open: CategoryLimit | undefined,
  opts: WriteCategoryLimitOptions,
): void {
  const name = `${TARGETS[target.type].label} with ID ${target.id}`;
  if (opts.forbidOpen && open) {
    throw new ConflictException(`${name} already has a limit`);
  }
  if (opts.requireOpen && !open) {
    throw new NotFoundException(`${name} has no limit`);
  }
}

/**
 * Locks the target's row (FOR UPDATE), plans and applies `change`; removing
 * the open limit also gives it a new id and marks its current period "do not
 * carry over", setting one clears that mark from the new type's current
 * period. Setting one after the old limit expired marks the old version's
 * period that ends where the new version starts, so the new limit starts from
 * zero. Setting one also keeps the rule "a group or its categories" (see
 * `limit-rule.ts`). Must run inside `tx`'s transaction; it neither forks nor
 * opens one, so a caller can combine it with its own writes. Returns the
 * version in force today after the write, or null.
 */
export async function writeLimit(
  tx: EntityManager,
  scope: LimitScope,
  change: CategoryLimitChange,
  opts: WriteCategoryLimitOptions,
): Promise<CategoryLimit | null> {
  const { householdId, target } = scope;
  const locked =
    change.kind === 'set'
      ? await lockForSet(tx, scope)
      : await lockTarget(tx, scope);
  await clearCarryStop(tx, scope, change, opts.today);
  if (change.kind === 'remove') await renewOpenId(tx, locked);
  const rows = await loadVersions(tx, locked, opts.today);

  const open = rows.find((r) => r.effective_to === null);
  assertOpenAllowed(target, open, opts);
  if (change.kind === 'set') {
    const start = limitPeriodStart(change.period_type, opts.today);
    await settleSetConflicts(tx, locked, start, opts.replaceLimitIds ?? []);
  }

  const full = await withCurrency(tx, householdId, change);
  // Snapshot before `applyPlan`, which closes `rows` in place.
  const versions = rows.map(toVersion);
  const plan = planLimitChange(versions, full, opts.today);
  if (plan.unchanged) return inForce(rows, opts.today);

  const after = await applyPlan(tx, rows, plan, () =>
    Object.assign(new CategoryLimit(), {
      household: tx.getReference(Household, householdId),
      ...locked,
      created_by: opts.userId ? tx.getReference(User, opts.userId) : null,
    }),
  );
  // A limit set after the old one expired starts from zero, even when the
  // new version starts in the past and would chain to the old one (HAN-157).
  // The `set` guard is deliberate: without an insert `restartStop` would
  // return null anyway.
  const restart =
    change.kind === 'set' ? restartStop(versions, plan, opts.today) : null;
  if (restart) {
    await insertCarryStop(
      tx,
      {
        ...scope,
        periodType: restart.period_type,
        periodStart: restart.period_start,
      },
      opts.userId,
    );
  }
  // A removed limit's balance stops with its last period, so a limit
  // recreated right after it starts from zero (HAN-25).
  if (change.kind === 'remove' && open) {
    await insertCarryStop(
      tx,
      {
        ...scope,
        periodType: open.period_type,
        periodStart: limitPeriodStart(open.period_type, opts.today),
      },
      opts.userId,
    );
  }
  return inForce(after, opts.today);
}

/** `writeLimit` for a category. */
// eslint-disable-next-line max-params -- сигнатура задана планом HAN-24 (Task 6 вызывает её из CategoryService)
export function writeCategoryLimit(
  tx: EntityManager,
  householdId: string,
  categoryId: string,
  change: CategoryLimitChange,
  opts: WriteCategoryLimitOptions,
): Promise<CategoryLimit | null> {
  const target = { type: 'category', id: categoryId } as const;
  return writeLimit(tx, { householdId, target }, change, opts);
}
