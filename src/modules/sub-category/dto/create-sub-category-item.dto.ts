import { IsString, IsOptional } from 'class-validator';
import {
  NAME_MAX_LENGTH,
  NAME_RULES_DESCRIPTION,
  NameRules,
} from '../../../common/validators/name-rules';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateSubCategoryItemDto {
  @ApiProperty({
    description: NAME_RULES_DESCRIPTION,
    example: 'Groceries',
    minLength: 1,
    maxLength: NAME_MAX_LENGTH,
  })
  @NameRules()
  name!: string;

  @ApiPropertyOptional({
    description: 'Sub-category description',
    example: 'Weekly grocery shopping expenses',
  })
  @IsString()
  @IsOptional()
  description?: string;
}
