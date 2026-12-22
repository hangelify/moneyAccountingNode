import { InternalServerErrorException } from '@nestjs/common';
import { CategoryLimit } from '../../entities/category-limit.entity';
import { decimalToNumber } from '../../common/utils/money.util';
import { CategoryLimitDto, LimitTargetDto } from './dto/category-limit.dto';

const targetOf = ({ id, category, group }: CategoryLimit): LimitTargetDto => {
  if (category) {
    return { type: 'category', id: category.id, name: category.name };
  }
  if (group) return { type: 'group', id: group.id, name: group.name };
  // The `category_limits_one_target` check rules this out.
  throw new InternalServerErrorException(`Limit ${id} has no target`);
};

/** A limit as responses show it; its category or group must be loaded. */
export const toCategoryLimitDto = (row: CategoryLimit): CategoryLimitDto => ({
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
