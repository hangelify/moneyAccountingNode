import { EntityManager, FilterQuery } from '@mikro-orm/core';
import { Category } from '../../entities/category.entity';
import type { CategoryGroup } from '../../entities/category-group.entity';

/**
 * Puts every category matching `where` into `group` (null = "no group") and
 * returns them. Every change of a category's group goes through here. Runs in
 * `tx`'s transaction and does not flush.
 *
 * The caller has locked the group the categories join or leave; here they are
 * locked by id. With one order everywhere, two changes of the same categories
 * wait for each other instead of deadlocking.
 */
export async function changeCategoriesGroup(
  tx: EntityManager,
  where: FilterQuery<Category>,
  group: CategoryGroup | null,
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
  for (const category of categories) category.group = group;
  return categories;
}

/**
 * NO KEY UPDATE, which MikroORM has no lock mode for: FOR UPDATE would also
 * wait for the FOR KEY SHARE a saved bill line takes on its category, in line
 * order, and the two could deadlock.
 */
async function lockCategories(tx: EntityManager, ids: string[]): Promise<void> {
  await tx.getConnection().execute(
    'select id from categories where id = any(?::uuid[]) order by id for no key update',
    // One array literal: a bound array would expand to a placeholder per id.
    [`{${ids.join(',')}}`],
    'all',
    tx.getTransactionContext(),
  );
}
