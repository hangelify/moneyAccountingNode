import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@mikro-orm/nestjs';
import { EntityRepository, EntityManager, LockMode } from '@mikro-orm/core';
import { Category } from '../../entities/category.entity';
import { Household } from '../../entities/household.entity';
import { CreateCategoryDto } from './dto/create-category.dto';
import { BulkCreateCategoryDto } from './dto/bulk-create-category.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { CategoryResponseDto } from './dto/category-response.dto';
import { CategoryBaseResponseDto } from './dto/category-base-response.dto';
import { toSubCategoryDto } from '../sub-category';
import { toCategoryBase } from './category-mapper';
import { writeCategoryLimit } from '../category-limit';
import { assertUniqueNames } from '../../common/utils/unique-names.util';
import {
  addCalendarDays,
  chisinauToday,
  todayIsoDate,
} from '../../common/utils/calendar-date';
import {
  RECENT_CATEGORIES_DAYS,
  RecentCategoryDto,
} from './dto/recent-categories.dto';

@Injectable()
export class CategoryService {
  constructor(
    @InjectRepository(Category)
    private readonly categoryRepository: EntityRepository<Category>,
    private readonly em: EntityManager,
  ) {}

  /** Create a new category in the household. */
  async createCategory(
    householdId: string,
    createCategoryDto: CreateCategoryDto,
  ): Promise<CategoryResponseDto> {
    const category = new Category();
    category.name = createCategoryDto.name;
    category.description = createCategoryDto.description;
    category.household = this.em.getReference(Household, householdId);

    await this.em.persist(category).flush();

    return toCategoryBase(category);
  }

  /** Create several categories in the household at once. */
  async bulkCreateCategories(
    householdId: string,
    bulkCreateCategoryDto: BulkCreateCategoryDto,
  ): Promise<CategoryResponseDto[]> {
    assertUniqueNames(bulkCreateCategoryDto.categories.map((c) => c.name));

    const categories: Category[] = [];

    for (const categoryItem of bulkCreateCategoryDto.categories) {
      const category = new Category();
      category.name = categoryItem.name;
      category.description = categoryItem.description;
      category.household = this.em.getReference(Household, householdId);
      categories.push(category);
    }

    await this.em.persist(categories).flush();

    return categories.map(toCategoryBase);
  }

  /**
   * Get a category by ID
   * Only returns category if it belongs to the household
   * Includes sub-categories in the response
   */
  async getCategory(
    id: string,
    householdId: string,
  ): Promise<CategoryResponseDto> {
    const category = await this.categoryRepository.findOne(
      { id, household: { id: householdId }, deleted_at: null },
      { populate: ['subCategories', 'group'] },
    );
    if (!category) {
      throw new NotFoundException(`Category with ID ${id} not found`);
    }

    const subCategories = category.subCategories
      .getItems()
      .filter((sc) => !sc.deleted_at)
      .map(toSubCategoryDto);

    return Object.assign(toCategoryBase(category), {
      sub_categories: subCategories,
    });
  }

  /**
   * Get all categories for a household
   * Returns categories that directly belong to the household
   * Does not include sub-categories in the response
   */
  async getAllUserCategories(
    householdId: string,
  ): Promise<CategoryBaseResponseDto[]> {
    const categories = await this.categoryRepository.find(
      { household: { id: householdId }, deleted_at: null },
      { orderBy: { name: 'asc' }, populate: ['group'] },
    );
    return categories.map(toCategoryBase);
  }

  /**
   * The (category, sub-category) pairs of the household's confirmed bills of
   * the last 90 days, newest use first. Deleted categories and sub-categories
   * are left out: they can no longer be picked.
   */
  async getRecentCategories(
    householdId: string,
    limit: number,
  ): Promise<RecentCategoryDto[]> {
    const since = addCalendarDays(chisinauToday(), -RECENT_CATEGORIES_DAYS);
    const rows = (await this.em.getConnection().execute(
      `SELECT c.id AS category_id, c.name AS category_name,
              sc.id AS sub_category_id, sc.name AS sub_category_name,
              max(b.bill_date)::text AS last_used_at
       FROM   bills b
       JOIN   bill_sub_categories l ON l.bill_id = b.id
       JOIN   categories c ON c.id = l.category_id AND c.deleted_at IS NULL
       LEFT   JOIN sub_categories sc ON sc.id = l.sub_category_id
       WHERE  b.household_id = ? AND b.status = 'confirmed'
         AND  b.deleted_at IS NULL AND b.bill_date >= ?
         AND  (l.sub_category_id IS NULL OR sc.deleted_at IS NULL)
       GROUP  BY c.id, c.name, sc.id, sc.name
       ORDER  BY max(b.bill_date) DESC, max(b.created_at) DESC,
                 c.id, sc.id NULLS FIRST
       LIMIT  ?`,
      [householdId, since, limit],
    )) as {
      category_id: string;
      category_name: string;
      sub_category_id: string | null;
      sub_category_name: string | null;
      last_used_at: string;
    }[];
    return rows.map((r) => ({
      category: { id: r.category_id, name: r.category_name },
      sub_category: r.sub_category_id
        ? { id: r.sub_category_id, name: r.sub_category_name! }
        : null,
      last_used_at: r.last_used_at,
    }));
  }

  /**
   * Update a category by ID
   * Only updates category if it belongs to the household
   */
  async updateCategory(
    id: string,
    householdId: string,
    updateCategoryDto: UpdateCategoryDto,
  ): Promise<CategoryResponseDto> {
    const category = await this.categoryRepository.findOne(
      { id, household: { id: householdId }, deleted_at: null },
      { populate: ['group'] },
    );
    if (!category) {
      throw new NotFoundException(`Category with ID ${id} not found`);
    }

    if (updateCategoryDto.name !== undefined)
      category.name = updateCategoryDto.name;
    if (updateCategoryDto.description !== undefined)
      category.description = updateCategoryDto.description;

    await this.em.persist(category).flush();

    return toCategoryBase(category);
  }

  /**
   * Soft delete a category by setting deleted_at timestamp
   * Only deletes category if it belongs to the household
   * Its live sub-categories are soft deleted in the same flush
   */
  async deleteCategory(
    id: string,
    householdId: string,
    now: Date = new Date(),
  ): Promise<void> {
    await this.em.fork().transactional(async (tx) => {
      // Lock first, then read sub-categories: one created concurrently is
      // either committed before the lock is granted (and loaded below) or
      // blocked until this transaction ends.
      const category = await tx.findOne(
        Category,
        { id, household: { id: householdId }, deleted_at: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      if (!category) {
        throw new NotFoundException(`Category with ID ${id} not found`);
      }
      await tx.populate(category, ['subCategories'], { refresh: true });
      // Before deleted_at is set: the lock inside only finds a live category,
      // and a pending change would be flushed by its first query.
      await writeCategoryLimit(
        tx,
        householdId,
        id,
        { kind: 'remove' },
        { userId: null, today: todayIsoDate(now) },
      );
      category.deleted_at = now;
      for (const sc of category.subCategories) {
        sc.deleted_at ??= now;
      }
      await tx.flush();
    });
  }
}
