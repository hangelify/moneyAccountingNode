import { BadRequestException } from '@nestjs/common';
import { EntityManager, LockMode } from '@mikro-orm/core';
import type { BillSubCategory } from '../../entities/bill-sub-category.entity';
import { CategoryGroup } from '../../entities/category-group.entity';

/**
 * The live groups of the household that `items` name as manual groups, by id,
 * locked FOR SHARE until the write commits (HAN-201). A group delete takes the
 * group FOR UPDATE and then clears its lines, so it waits for this write and
 * clears its lines too. Call it inside the write's transaction, before the
 * lines are written. Throws 400 on a group that is unknown, deleted or of
 * another household.
 */
export async function lockLineGroups(
  em: EntityManager,
  householdId: string,
  items: { group_id?: string | null }[],
): Promise<Map<string, CategoryGroup>> {
  const ids = new Set<string>();
  for (const { group_id } of items) if (group_id) ids.add(group_id);
  if (!ids.size) return new Map();

  const found = await em.find(
    CategoryGroup,
    { id: { $in: [...ids] }, household: householdId, deleted_at: null },
    { lockMode: LockMode.PESSIMISTIC_READ },
  );
  const byId = new Map(found.map((g) => [g.id, g]));
  const missing = [...ids].filter((id) => !byId.has(id));
  if (missing.length) {
    throw new BadRequestException(
      `Category group with ID ${missing.join(', ')} not found`,
    );
  }
  return byId;
}

/**
 * Applies a line's `group_id` from a write: omitted keeps the manual group,
 * null drops it (the line is in its category's group), an id sets it. The id
 * must be in `groups` (from `lockLineGroups`).
 */
export function applyLineGroup(
  line: BillSubCategory,
  groupId: string | null | undefined,
  groups: Map<string, CategoryGroup>,
): void {
  if (groupId === undefined) return;
  if (groupId === null) {
    line.group = null;
    return;
  }
  const group = groups.get(groupId);
  if (!group) throw new Error(`Group ${groupId} was not locked for the write`);
  line.group = group;
}
