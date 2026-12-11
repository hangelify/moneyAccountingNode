import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsUUID,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { ReplaceLimitIds } from '../../category-limit';

const MAX_ASSIGNED_CATEGORIES = 100;

export class AssignCategoriesDto {
  @ApiProperty({
    type: [String],
    format: 'uuid',
    minItems: 1,
    maxItems: MAX_ASSIGNED_CATEGORIES,
    uniqueItems: true,
    description:
      'The categories to put into the group, all of the household in the path',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ASSIGNED_CATEGORIES)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  category_ids!: string[];

  @ReplaceLimitIds()
  replace_limit_ids?: string[];
}
