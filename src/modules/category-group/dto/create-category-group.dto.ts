import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsSafeName } from '../../../common/validators/is-safe-name';
import { TrimString } from '../../../common/transforms/trim-string';

const GROUP_NAME_MAX_LENGTH = 40;

export class CreateCategoryGroupDto {
  @ApiProperty({
    description:
      'Group name, trimmed; unique case-insensitively in the household',
    example: 'Groceries',
    minLength: 1,
    maxLength: GROUP_NAME_MAX_LENGTH,
  })
  @TrimString()
  @IsString()
  @MinLength(1)
  @MaxLength(GROUP_NAME_MAX_LENGTH)
  @IsSafeName()
  name!: string;

  @ApiPropertyOptional({
    description:
      'Position in the list (ascending, ties by name). Default: after the last group',
    example: 0,
    minimum: 0,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  sort_order?: number;
}
