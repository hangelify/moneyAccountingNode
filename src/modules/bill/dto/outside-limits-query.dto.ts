import { IsEnum, IsOptional } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { LimitPeriodType } from '../../../types/limit-period-type.enum';
import { IsCalendarDate } from '../../../common/validators/is-calendar-date';
import { ListBillsQueryDto } from './list-bills-query.dto';

/**
 * Query of `GET bills/outside-limits`: the list filters plus the limit
 * period, which frames them (HAN-155).
 */
export class OutsideLimitsQueryDto extends ListBillsQueryDto {
  @ApiProperty({
    description:
      'Calendar period type, as in the limits report; date_from / date_to only narrow the period',
    enum: LimitPeriodType,
    example: LimitPeriodType.MONTHLY,
  })
  @IsEnum(LimitPeriodType)
  period_type!: LimitPeriodType;

  @ApiPropertyOptional({
    description:
      'Any day of the period (YYYY-MM-DD); defaults to today (UTC). Future days are allowed.',
    example: '2026-11-15',
    format: 'date',
  })
  @IsOptional()
  @IsCalendarDate()
  date?: string;
}
