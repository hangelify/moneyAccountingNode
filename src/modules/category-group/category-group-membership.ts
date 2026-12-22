import { EntityManager, FilterQuery } from '@mikro-orm/core';
import { Category } from '../../entities/category.entity';
import type { CategoryGroup } from '../../entities/category-group.entity';
import { lockCategories } from '../category-limit';

/**
 * Puts every category matching `where` into `group` (null = "no group") and
 * returns them. Every change of a category's group goes through here. Runs in
 * `tx`'s transaction and does not flush.
 *
 * The caller has locked the group the categories join or leave; here they are
 * locked by id. With one order everywhere, two changes of the same categories
 * wait for each other instead of deadlocking.
 *
 * `beforeChange` gets the locked categories, still in their old groups; what
 * it throws refuses the whole change.
 */
export async function changeCategoriesGroup(
  tx: EntityManager,
  where: FilterQuery<Category>,
  group: CategoryGroup | null,
  beforeChange?: (categories: Category[]) => Promise<void>,
): Promise<Category[]> {
  const candidates = await tx.find(Category, where, {
    fields: ['id'],
    disableIdentityMap: true,
  });
  await lockCategories(
    tx,
    candidates.map((c) => c.id),
  );
  // Read again under the lock: a category may have been deleted or moved
  // while this transaction waited.
  const categories = await tx.find(Category, where, { refresh: true });
  await beforeChange?.(categories);
  for (const category of categories) category.group = group;
  return categories;
}
