import { IsString, IsOptional } from 'class-validator';
import {
  NAME_MAX_LENGTH,
  NameRules,
} from '../../../common/validators/name-rules';
import { ApiPropertyOptional } from '@nestjs/swagger';

export class UpdateCategoryDto {
  @ApiPropertyOptional({
    description:
      "1–40 characters: letters, digits, spaces, emoji and & - , . ( ) ' /",
    example: 'Food & Dining',
    minLength: 1,
    maxLength: NAME_MAX_LENGTH,
  })
  @NameRules()
  @IsOptional()
  name?: string;

  @ApiPropertyOptional({
    description: 'Category description',
    example: 'Expenses related to food and dining',
  })
  @IsString()
  @IsOptional()
  description?: string;
}
