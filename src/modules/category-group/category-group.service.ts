import { Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager, LockMode } from '@mikro-orm/core';
import { CategoryGroup } from '../../entities/category-group.entity';
import { BillSubCategory } from '../../entities/bill-sub-category.entity';
import { Category } from '../../entities/category.entity';
import { Household } from '../../entities/household.entity';
import { todayIsoDate } from '../../common/utils/calendar-date';
import {
  lockHouseholdLimits,
  settleMoveConflicts,
  writeLimit,
} from '../category-limit';
import { changeCategoriesGroup } from './category-group-membership';
import { CreateCategoryGroupDto } from './dto/create-category-group.dto';
import { UpdateCategoryGroupDto } from './dto/update-category-group.dto';
import {
  CategoryGroupDto,
  CategoryGroupListDto,
  CategoryGroupWithCategoriesDto,
  CategoryRefDto,
} from './dto/category-group-response.dto';

export interface AssignCategoriesOptions {
  /** Limits of the categories the move may end (HAN-169). */
  replaceLimitIds?: string[];
  now?: Date;
}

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

  /** Rename and/or move a live group of the household. */
  async update(
    id: string,
    householdId: string,
    dto: UpdateCategoryGroupDto,
  ): Promise<CategoryGroupDto> {
    const group = await this.em.findOne(CategoryGroup, {
      id,
      household: householdId,
      deleted_at: null,
    });
    if (!group) throw notFound(id);
    if (dto.name !== undefined) group.name = dto.name;
    if (dto.sort_order !== undefined) group.sort_order = dto.sort_order;
    await this.em.flush();
    return this.toDto(group);
  }

  /**
   * Soft delete a live group. In the same transaction its categories become
   * ungrouped and the bill lines put in it by hand go back to their
   * category's group: `on delete set null` only fires on a real delete. Its
   * open limit runs to the end of the current period.
   */
  async remove(
    id: string,
    householdId: string,
    now: Date = new Date(),
  ): Promise<void> {
    await this.em.fork().transactional(async (tx) => {
      const group = await this.lockGroup(tx, id, householdId);
      // Before deleted_at is set: the write only finds a live group.
      await writeLimit(
        tx,
        { householdId, target: { type: 'group', id } },
        { kind: 'remove' },
        { userId: null, today: todayIsoDate(now) },
      );
      await changeCategoriesGroup(tx, { group: id }, null);
      await tx.nativeUpdate(BillSubCategory, { group: id }, { group: null });
      group.deleted_at = now;
    });
  }

  /**
   * Put categories into a live group, out of any other; the ones already in it
   * stay. All or nothing: one category that is not live in the household → 404,
   * one with a limit while the group has one too → 409, unless `opts` names
   * the limits to end.
   */
  async assignCategories(
    id: string,
    householdId: string,
    categoryIds: string[],
    opts: AssignCategoriesOptions = {},
  ): Promise<CategoryGroupWithCategoriesDto> {
    // The database answers lower-case ids.
    const ids = categoryIds.map((c) => c.toLowerCase());
    return this.em.fork().transactional(async (tx) => {
      const group = await this.lockGroup(tx, id, householdId);
      await changeCategoriesGroup(
        tx,
        { id: { $in: ids }, household: householdId, deleted_at: null },
        group,
        async (found) => {
          assertAllFound(ids, found);
          const joining = found.filter((c) => c.group?.id !== group.id);
          await settleMoveConflicts(
            tx,
            {
              groupId: group.id,
              categoryIds: joining.map((c) => c.id),
              today: todayIsoDate(opts.now ?? new Date()),
            },
            opts.replaceLimitIds ?? [],
          );
        },
      );
      await tx.flush();

      const categories = await tx.find(
        Category,
        { group: id, deleted_at: null },
        { orderBy: { name: 'asc' } },
      );
      const dto = this.withCategories(group);
      dto.categories = categories.map((c) => ({ id: c.id, name: c.name }));
      return dto;
    });
  }

  /** Take a live category out of a live group; not in this group → 404. */
  async removeCategory(
    id: string,
    householdId: string,
    categoryId: string,
  ): Promise<void> {
    await this.em.fork().transactional(async (tx) => {
      await this.lockGroup(tx, id, householdId);
      const removed = await changeCategoriesGroup(
        tx,
        { id: categoryId, household: householdId, group: id, deleted_at: null },
        null,
      );
      if (removed.length === 0) {
        throw new NotFoundException(
          `Category with ID ${categoryId} is not in this group`,
        );
      }
    });
  }

  /**
   * The live group of the household, locked FOR UPDATE; else 404. Every
   * caller changes which categories the group has, so the household's limits
   * are locked first (HAN-169).
   */
  private async lockGroup(
    tx: EntityManager,
    id: string,
    householdId: string,
  ): Promise<CategoryGroup> {
    await lockHouseholdLimits(tx, householdId);
    const group = await tx.findOne(
      CategoryGroup,
      { id, household: householdId, deleted_at: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    );
    if (!group) throw notFound(id);
    return group;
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

function notFound(id: string): NotFoundException {
  return new NotFoundException(`Category group with ID ${id} not found`);
}

function assertAllFound(ids: string[], found: Category[]): void {
  const live = new Set(found.map((c) => c.id));
  const missing = ids.filter((id) => !live.has(id));
  if (missing.length > 0) {
    throw new NotFoundException(`Categories not found: ${missing.join(', ')}`);
  }
}
