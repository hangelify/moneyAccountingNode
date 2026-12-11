import { EntityManager, FilterQuery, LockMode } from '@mikro-orm/core';
import { Category } from '../../entities/category.entity';
import type { CategoryGroup } from '../../entities/category-group.entity';

/**
 * Puts every category matching `where` into `group` (null = "no group") and
 * returns them. Every change of a category's group goes through here. Runs in
 * `tx`'s transaction and does not flush.
 *
 * The caller has locked the group the categories join or leave; here they are
 * locked FOR UPDATE by id. With one order everywhere, two changes of the same
 * categories wait for each other instead of deadlocking.
 */
export async function changeCategoriesGroup(
  tx: EntityManager,
  where: FilterQuery<Category>,
  group: CategoryGroup | null,
): Promise<Category[]> {
  const categories = await tx.find(Category, where, {
    lockMode: LockMode.PESSIMISTIC_WRITE,
    orderBy: { id: 'asc' },
  });
  for (const category of categories) category.group = group;
  return categories;
}
