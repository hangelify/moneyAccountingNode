import { ValidateIf } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { NAME_RULES_DESCRIPTION } from '../../../common/validators/name-rules';
import {
  GROUP_NAME_MAX_LENGTH,
  GroupNameRules,
  SortOrderRules,
} from './category-group-fields';

// Omitted fields stay as they are; null is not "omitted" and is rejected
// (IsOptional would let null through to a NOT NULL column).
const unlessOmitted = (): PropertyDecorator =>
  ValidateIf((_dto: object, value: unknown) => value !== undefined);

/** Name and/or position. */
export class UpdateCategoryGroupDto {
  @ApiPropertyOptional({
    description: `New group name. ${NAME_RULES_DESCRIPTION}; unique case-insensitively in the household`,
    example: 'Food',
    minLength: 1,
    maxLength: GROUP_NAME_MAX_LENGTH,
  })
  @unlessOmitted()
  @GroupNameRules()
  name?: string;

  @ApiPropertyOptional({
    description: 'New position in the list (ascending, ties by name)',
    example: 2,
    minimum: 0,
  })
  @unlessOmitted()
  @SortOrderRules()
  sort_order?: number;
}
