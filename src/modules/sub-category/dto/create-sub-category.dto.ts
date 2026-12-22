import { IsString, IsOptional, IsUUID } from 'class-validator';
import {
  NAME_MAX_LENGTH,
  NameRules,
} from '../../../common/validators/name-rules';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateSubCategoryDto {
  @ApiProperty({
    description:
      "1–40 characters: letters, digits, spaces, emoji and & - , . ( ) ' /",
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

  @ApiProperty({
    description: 'Category ID to link this sub-category to',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsUUID()
  category_id!: string;
}
