import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { LimitConflictReason } from '../limit-rule';
import { CategoryLimitDto } from './category-limit.dto';

const REASONS: LimitConflictReason[] = [
  'group_has_category_limits',
  'category_in_limited_group',
  'move_conflicts_with_group_limit',
];

/** A 409 of the rule "a limit on a group or on its categories" (HAN-169). */
export class LimitConflictDto {
  @ApiProperty({ example: 409 })
  statusCode!: number;

  @ApiProperty({ example: 'Categories of the group have limits' })
  message!: string;

  @ApiPropertyOptional({
    description: 'The rule broken; absent when the target already has a limit',
    enum: REASONS,
  })
  reason?: LimitConflictReason;

  @ApiPropertyOptional({
    type: [CategoryLimitDto],
    description:
      'With `reason`: every limit in the way. Send their ids in `replace_limit_ids` to replace them.',
  })
  conflicts?: CategoryLimitDto[];
}
