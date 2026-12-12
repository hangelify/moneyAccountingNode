import { IsOptional, IsUUID, ValidateIf } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { OutsideLimitsQueryDto } from './outside-limits-query.dto';

/**
 * Query of `GET bills/by-category-group/:groupId`: the list filters, the
 * limit period and, for a row of the group's breakdown, its category
 * (HAN-198).
 */
export class BillsByGroupQueryDto extends OutsideLimitsQueryDto {
  @ApiPropertyOptional({
    description:
      "A category of the group's breakdown in the limits report: only the group's lines in it; 'none' for the lines without a category",
    example: 'none',
    oneOf: [
      { type: 'string', format: 'uuid' },
      { type: 'string', enum: ['none'] },
    ],
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== 'none')
  @IsUUID()
  category_id?: string;
}
