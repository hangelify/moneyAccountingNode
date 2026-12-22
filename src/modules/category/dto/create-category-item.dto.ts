import { IsString, IsOptional } from 'class-validator';
import {
  NAME_MAX_LENGTH,
  NameRules,
} from '../../../common/validators/name-rules';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateCategoryItemDto {
  @ApiProperty({
    description:
      "1–40 characters: letters, digits, spaces, emoji and & - , . ( ) ' /",
    example: 'Food & Dining',
    minLength: 1,
    maxLength: NAME_MAX_LENGTH,
  })
  @NameRules()
  name!: string;

  @ApiPropertyOptional({
    description: 'Category description',
    example: 'Expenses related to food and dining',
  })
  @IsString()
  @IsOptional()
  description?: string;
}
