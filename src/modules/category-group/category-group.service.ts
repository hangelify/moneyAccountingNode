import { Injectable } from '@nestjs/common';
import { EntityManager } from '@mikro-orm/core';
import { CategoryGroup } from '../../entities/category-group.entity';
import { Category } from '../../entities/category.entity';
import { Household } from '../../entities/household.entity';
import { CreateCategoryGroupDto } from './dto/create-category-group.dto';
import {
  CategoryGroupDto,
  CategoryGroupListDto,
  CategoryGroupWithCategoriesDto,
  CategoryRefDto,
} from './dto/category-group-response.dto';

@Injectable()
export class CategoryGroupService {
  constructor(private readonly em: EntityManager) {}

  /** Create a group; without sort_order it goes after the last live group. */
  async create(
    householdId: string,
    dto: CreateCategoryGroupDto,
  ): Promise<CategoryGroupDto> {
    const group = new CategoryGroup();
    group.household = this.em.getReference(Household, householdId);
    group.name = dto.name;
    group.sort_order =
      dto.sort_order ?? (await this.nextSortOrder(householdId));
    await this.em.persist(group).flush();
    return this.toDto(group);
  }

  /** Live groups with their live categories, and the live ungrouped ones. */
  async list(householdId: string): Promise<CategoryGroupListDto> {
    const groups = await this.em.find(
      CategoryGroup,
      { household: householdId, deleted_at: null },
      { orderBy: { sort_order: 'asc', name: 'asc' } },
    );
    const categories = await this.em.find(
      Category,
      { household: householdId, deleted_at: null },
      { orderBy: { name: 'asc' } },
    );

    const byGroup = new Map<string, CategoryGroupWithCategoriesDto>(
      groups.map((g) => [g.id, this.withCategories(g)]),
    );
    const ungrouped: CategoryRefDto[] = [];
    for (const c of categories) {
      const ref = { id: c.id, name: c.name };
      const target = c.group ? byGroup.get(c.group.id) : undefined;
      if (target) target.categories.push(ref);
      else ungrouped.push(ref);
    }
    return { groups: [...byGroup.values()], ungrouped };
  }

  private async nextSortOrder(householdId: string): Promise<number> {
    const rows = (await this.em.getConnection().execute(
      `SELECT coalesce(max(sort_order) + 1, 0) AS next
       FROM   category_groups
       WHERE  household_id = ? AND deleted_at IS NULL`,
      [householdId],
    )) as { next: string }[];
    return Number(rows[0]?.next ?? 0);
  }

  private withCategories(group: CategoryGroup): CategoryGroupWithCategoriesDto {
    return Object.assign(this.toDto(group), { categories: [] });
  }

  private toDto(group: CategoryGroup): CategoryGroupDto {
    return {
      id: group.id,
      name: group.name,
      sort_order: group.sort_order,
      template_key: group.template_key ?? null,
      created_at: group.created_at,
      updated_at: group.updated_at,
    };
  }
}
