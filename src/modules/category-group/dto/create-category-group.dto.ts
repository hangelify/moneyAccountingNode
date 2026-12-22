import { IsOptional } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { NAME_RULES_DESCRIPTION } from '../../../common/validators/name-rules';
import {
  GROUP_NAME_MAX_LENGTH,
  GroupNameRules,
  SortOrderRules,
} from './category-group-fields';

export class CreateCategoryGroupDto {
  @ApiProperty({
    description: `Group name. ${NAME_RULES_DESCRIPTION}; unique case-insensitively in the household`,
    example: 'Groceries',
    minLength: 1,
    maxLength: GROUP_NAME_MAX_LENGTH,
  })
  @GroupNameRules()
  name!: string;

  @ApiPropertyOptional({
    description:
      'Position in the list (ascending, ties by name). Default: after the last group',
    example: 0,
    minimum: 0,
  })
  @IsOptional()
  @SortOrderRules()
  sort_order?: number;
}
