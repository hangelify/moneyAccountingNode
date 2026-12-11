import type { EntityManager } from '@mikro-orm/core';
import { Category } from '../../entities/category.entity';
import { CategoryGroup } from '../../entities/category-group.entity';
import { Household } from '../../entities/household.entity';
import { changeCategoriesGroup } from '../category-group';
import { lockCategories } from '../category-limit';
import {
  DEFAULT_CATEGORY_GROUPS,
  DEFAULT_CATEGORY_TREE,
  type DefaultGroupKey,
} from './defaults';

export interface SeededGroups {
  /** The live group of each default key; a deleted or blocked one is absent. */
  byKey: ReadonlyMap<DefaultGroupKey, CategoryGroup>;
  /** Keys of the groups this call created. */
  created: ReadonlySet<DefaultGroupKey>;
}

/**
 * Creates the default groups the household never had, after its last live
 * group. A live group that already has a default name and no key becomes the
 * default one as it is. A key seen before, even on a deleted group, is left
 * alone: the user's renames and deletions stay. Runs in `tx`'s transaction,
 * under `lockHouseholdLimits`, and flushes.
 */
export async function seedDefaultGroups(
  tx: EntityManager,
  householdId: string,
): Promise<SeededGroups> {
  // Deleted ones too: they keep their key.
  const groups = await tx.find(CategoryGroup, { household: householdId });
  const live = groups.filter((g) => !g.deleted_at);
  const withKey = new Map(groups.map((g) => [g.template_key, g]));
  const withName = new Map(live.map((g) => [g.name.toLowerCase(), g]));
  const firstOrder = Math.max(-1, ...live.map((g) => g.sort_order)) + 1;

  const byKey = new Map<DefaultGroupKey, CategoryGroup>();
  const created = new Set<DefaultGroupKey>();
  for (const [position, { key, name }] of DEFAULT_CATEGORY_GROUPS.entries()) {
    const known = withKey.get(key);
    if (known) {
      if (!known.deleted_at) byKey.set(key, known);
      continue;
    }
    const sameName = withName.get(name.toLowerCase());
    if (sameName) {
      if (sameName.template_key) continue;
      sameName.template_key = key;
      byKey.set(key, sameName);
      continue;
    }
    const group = new CategoryGroup();
    group.household = tx.getReference(Household, householdId);
    group.name = name;
    group.sort_order = firstOrder + position;
    group.template_key = key;
    tx.persist(group);
    byKey.set(key, group);
    created.add(key);
  }
  await tx.flush();
  return { byKey, created };
}

/**
 * Puts the ungrouped default categories the household already has into the
 * groups just created. A group that was there before gets none: the user
 * may have taken them out, and it may have a limit (HAN-169).
 */
export async function fillCreatedGroups(
  em: EntityManager,
  householdId: string,
  { byKey, created }: SeededGroups,
): Promise<void> {
  if (created.size === 0) return;
  const keyOf = new Map(
    DEFAULT_CATEGORY_TREE.map((n) => [n.name.toLowerCase(), n.group]),
  );
  const ungrouped = await em.find(Category, {
    household: householdId,
    group: null,
    deleted_at: null,
  });
  const idsByKey = new Map([...created].map((key) => [key, [] as string[]]));
  for (const c of ungrouped) {
    const key = keyOf.get(c.name.toLowerCase());
    if (key) idsByKey.get(key)?.push(c.id);
  }
  // All at once, by id: a copy of the budget locks its categories in that
  // order, and a lock per group could deadlock with it.
  await lockCategories(em, [...idsByKey.values()].flat());
  for (const [key, ids] of idsByKey) {
    if (ids.length === 0) continue;
    await changeCategoriesGroup(
      em,
      { id: { $in: ids }, group: null, deleted_at: null },
      byKey.get(key) ?? null,
    );
  }
  await em.flush();
}
