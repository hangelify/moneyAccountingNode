import { IsEnum, IsOptional } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { LimitPeriodType } from '../../../types/limit-period-type.enum';
import { IsCalendarDate } from '../../../common/validators/is-calendar-date';
import { ListBillsQueryDto } from './list-bills-query.dto';

/**
 * Query of `GET bills/by-category/:categoryId`: the list filters and, for the
 * limits report's row, its limit period (HAN-198).
 */
export class BillsByCategoryQueryDto extends ListBillsQueryDto {
  @ApiPropertyOptional({
    description:
      "Limit period type: with it the list holds only the lines that count against the category's limit in the period (as the limits report row), and date_from / date_to only narrow the period. Without it, every line of the category.",
    enum: LimitPeriodType,
    example: LimitPeriodType.MONTHLY,
  })
  @IsOptional()
  @IsEnum(LimitPeriodType)
  period_type?: LimitPeriodType;

  @ApiPropertyOptional({
    description:
      'Any day of the period (YYYY-MM-DD), only with period_type; defaults to today (UTC).',
    example: '2026-11-15',
    format: 'date',
  })
  @IsOptional()
  @IsCalendarDate()
  date?: string;
}
