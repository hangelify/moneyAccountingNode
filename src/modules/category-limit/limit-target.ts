// What a spending limit is set on: a category or a group of categories
// (HAN-194). Everything that differs between the two is in this file.

import { NotFoundException } from '@nestjs/common';
import { EntityManager, LockMode } from '@mikro-orm/core';
import { Category } from '../../entities/category.entity';
import { CategoryGroup } from '../../entities/category-group.entity';

/** The category or the group a limit is set on. */
export interface LimitTarget {
  type: 'category' | 'group';
  id: string;
}

/** A limit target with the name of its category or group. */
export type NamedLimitTarget = LimitTarget & { name: string };

/**
 * Key of a target in maps of the report: `category:<id>` or `group:<id>`,
 * the format `lineTargetSql` gives a line's target in.
 */
export const targetKey = (t: LimitTarget): string => `${t.type}:${t.id}`;

/** A limit target and the household it must belong to. */
export interface LimitScope {
  householdId: string;
  target: LimitTarget;
}

interface TargetFacts {
  table: 'categories' | 'category_groups';
  /** Column of `category_limits` and `category_limit_carry_stops`. */
  column: 'category_id' | 'group_id';
  /** The target in error messages. */
  label: 'Category' | 'Category group';
  /**
   * Whether a deleted target still takes "do not carry over" marks: the
   * report lists archived categories, but never deleted groups.
   */
  markedWhenDeleted: boolean;
}

/** The only source of table and column names put into SQL for a target. */
export const TARGETS: Record<LimitTarget['type'], TargetFacts> = {
  category: {
    table: 'categories',
    column: 'category_id',
    label: 'Category',
    markedWhenDeleted: true,
  },
  group: {
    table: 'category_groups',
    column: 'group_id',
    label: 'Category group',
    markedWhenDeleted: false,
  },
};

/**
 * The target's row under the name of its relation in `CategoryLimit`: spread
 * it into a filter or a new limit, and the other relation stays empty.
 */
export type LockedTarget = { category: Category } | { group: CategoryGroup };

/** The live target of the household, locked FOR UPDATE; else 404. */
export async function lockTarget(
  tx: EntityManager,
  { householdId, target }: LimitScope,
): Promise<LockedTarget> {
  // Serialises every limit write of the target, so two requests never plan
  // from the same versions.
  const where = {
    id: target.id,
    household: { id: householdId },
    deleted_at: null,
  };
  const lock = { lockMode: LockMode.PESSIMISTIC_WRITE } as const;
  if (target.type === 'category') {
    const category = await tx.findOne(Category, where, lock);
    if (category) return { category };
  } else {
    const group = await tx.findOne(CategoryGroup, where, lock);
    if (group) return { group };
  }
  throw new NotFoundException(
    `${TARGETS[target.type].label} with ID ${target.id} not found`,
  );
}

/**
 * Locks categories by id, the one order for every lock of several of them.
 * NO KEY UPDATE, which MikroORM has no lock mode for: FOR UPDATE would also
 * wait for the FOR KEY SHARE a saved bill line takes on its category, in line
 * order, and the two could deadlock.
 */
export async function lockCategories(
  tx: EntityManager,
  ids: string[],
): Promise<void> {
  await tx.getConnection().execute(
    'select id from categories where id = any(?::uuid[]) order by id for no key update',
    // One array literal: a bound array would expand to a placeholder per id.
    [`{${ids.join(',')}}`],
    'all',
    tx.getTransactionContext(),
  );
}
