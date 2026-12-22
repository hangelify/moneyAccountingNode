import { IsString, IsOptional } from 'class-validator';
import {
  NAME_MAX_LENGTH,
  NameRules,
} from '../../../common/validators/name-rules';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateSubCategoryItemDto {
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
}
