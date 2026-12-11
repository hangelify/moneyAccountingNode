import type { CategoryGroup } from '../../entities/category-group.entity';
import type { CategoryGroupRefDto } from './dto/category-group-response.dto';

/**
 * The group of a category as responses show it; null for no group and for a
 * deleted one. The group must be loaded (populated), not a bare reference.
 */
export function toCategoryGroupRef(
  group: CategoryGroup | null | undefined,
): CategoryGroupRefDto | null {
  if (!group || group.deleted_at) return null;
  return { id: group.id, name: group.name };
}
