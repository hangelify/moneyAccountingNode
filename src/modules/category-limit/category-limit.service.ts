import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { EntityManager, FilterQuery } from '@mikro-orm/core';
import { CategoryLimit } from '../../entities/category-limit.entity';
import { decimalToNumber } from '../../common/utils/money.util';
import { todayIsoDate } from '../../common/utils/calendar-date';
import {
  CategoryLimitChange,
  WriteCategoryLimitOptions,
  writeLimit,
} from './category-limit-write';
import {
  CategoryLimitDto,
  CreateCategoryLimitDto,
  LimitTargetDto,
  UpdateCategoryLimitDto,
} from './dto/category-limit.dto';
import { LimitScope, TARGETS } from './limit-target';

/** A group and the household it must belong to. */
export interface GroupLimitScope {
  householdId: string;
  groupId: string;
}

const categoryScope = (householdId: string, id: string): LimitScope => ({
  householdId,
  target: { type: 'category', id },
});

const groupScope = ({ householdId, groupId }: GroupLimitScope): LimitScope => ({
  householdId,
  target: { type: 'group', id: groupId },
});

const setTo = (dto: UpdateCategoryLimitDto): CategoryLimitChange => ({
  kind: 'set',
  period_type: dto.period_type,
  amount: dto.amount,
});

const targetOf = ({ id, category, group }: CategoryLimit): LimitTargetDto => {
  if (category) {
    return { type: 'category', id: category.id, name: category.name };
  }
  if (group) return { type: 'group', id: group.id, name: group.name };
  // The `category_limits_one_target` check rules this out.
  throw new InternalServerErrorException(`Limit ${id} has no target`);
};

const toDto = (row: CategoryLimit): CategoryLimitDto => ({
  id: row.id,
  target: targetOf(row),
  category_id: row.category?.id ?? null,
  category_name: row.category?.name ?? null,
  category_archived: row.category ? row.category.deleted_at != null : null,
  period_type: row.period_type,
  amount: decimalToNumber(row.amount),
  currency: row.currency,
  effective_from: row.effective_from,
  effective_to: row.effective_to,
});

/** Versioned spending limits of a household's categories and groups. */
@Injectable()
export class CategoryLimitService {
  constructor(private readonly em: EntityManager) {}

  /**
   * Without history: the versions in force today, at most one per target.
   * With history: every version, those of one target by start. Groups come
   * first, in the order of the group list, then categories: by name, in the
   * history by id. Limits of deleted groups are left out.
   */
  async list(
    householdId: string,
    includeHistory: boolean,
    now: Date = new Date(),
  ): Promise<CategoryLimitDto[]> {
    const today = todayIsoDate(now);
    const where: FilterQuery<CategoryLimit> = {
      household: householdId,
      $and: [
        { $or: [{ group: null }, { group: { deleted_at: null } }] },
        includeHistory
          ? {}
          : {
              effective_from: { $lte: today },
              $or: [{ effective_to: null }, { effective_to: { $gt: today } }],
            },
      ],
    };
    const rows = await this.em.fork().find(CategoryLimit, where, {
      populate: ['category', 'group'],
      // PostgreSQL sorts nulls last, so limits of groups come first.
      orderBy: [
        { group: { sort_order: 'asc', name: 'asc', id: 'asc' } },
        {
          category: includeHistory ? { id: 'asc' } : { name: 'asc', id: 'asc' },
        },
        { effective_from: 'asc' },
      ],
    });
    return rows.map(toDto);
  }

  /** A limit for a category with no open one; 409 if it has one. */
  create(
    householdId: string,
    userId: string,
    dto: CreateCategoryLimitDto,
    now: Date = new Date(),
  ): Promise<CategoryLimitDto> {
    return this.write(categoryScope(householdId, dto.category_id), setTo(dto), {
      userId,
      today: todayIsoDate(now),
      forbidOpen: true,
    });
  }

  /** Replaces the open limit from the start of the new type's period. */
  // eslint-disable-next-line max-params -- сигнатура задана планом HAN-24; `now` подменяют тесты
  update(
    householdId: string,
    userId: string,
    categoryId: string,
    dto: UpdateCategoryLimitDto,
    now: Date = new Date(),
  ): Promise<CategoryLimitDto> {
    return this.write(categoryScope(householdId, categoryId), setTo(dto), {
      userId,
      today: todayIsoDate(now),
      requireOpen: true,
    });
  }

  /** Closes the open limit at the end of its current period; returns it. */
  remove(
    householdId: string,
    userId: string,
    categoryId: string,
    now: Date = new Date(),
  ): Promise<CategoryLimitDto> {
    return this.write(
      categoryScope(householdId, categoryId),
      { kind: 'remove' },
      { userId, today: todayIsoDate(now), requireOpen: true },
    );
  }

  /** A limit for a group with no open one; 409 if it has one. */
  createForGroup(
    scope: GroupLimitScope,
    userId: string,
    dto: UpdateCategoryLimitDto,
    now: Date = new Date(),
  ): Promise<CategoryLimitDto> {
    const opts = { userId, today: todayIsoDate(now), forbidOpen: true };
    return this.write(groupScope(scope), setTo(dto), opts);
  }

  /** `update` for a group. */
  updateForGroup(
    scope: GroupLimitScope,
    userId: string,
    dto: UpdateCategoryLimitDto,
    now: Date = new Date(),
  ): Promise<CategoryLimitDto> {
    const opts = { userId, today: todayIsoDate(now), requireOpen: true };
    return this.write(groupScope(scope), setTo(dto), opts);
  }

  /** `remove` for a group. */
  removeForGroup(
    scope: GroupLimitScope,
    userId: string,
    now: Date = new Date(),
  ): Promise<CategoryLimitDto> {
    const opts = { userId, today: todayIsoDate(now), requireOpen: true };
    return this.write(groupScope(scope), { kind: 'remove' }, opts);
  }

  private write(
    scope: LimitScope,
    change: CategoryLimitChange,
    opts: WriteCategoryLimitOptions,
  ): Promise<CategoryLimitDto> {
    return this.em.fork().transactional(async (tx) => {
      const row = await writeLimit(tx, scope, change, opts);
      // An open version exists after every write the options allow.
      if (!row) {
        const { type, id } = scope.target;
        throw new InternalServerErrorException(
          `${TARGETS[type].label} with ID ${id} has no limit in force after the write`,
        );
      }
      return toDto(row);
    });
  }
}
