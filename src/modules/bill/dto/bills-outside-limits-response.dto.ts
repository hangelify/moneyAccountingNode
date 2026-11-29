import { ApiProperty } from '@nestjs/swagger';
import { Currency } from '../../../types/currency.enum';
import { LimitPeriodType } from '../../../types/limit-period-type.enum';
import { BillListItemDto } from './bill-response.dto';
import { PaginationMetaDto } from './bill-list-response.dto';

export class BillOutsideLimitsItemDto extends BillListItemDto {
  @ApiProperty({
    type: Number,
    nullable: true,
    example: 12.5,
    description:
      "Sum of the bill's lines outside limits (no category, or a category without a limit in the period), in household_currency at the official rate of bill_date; null when no rate is saved",
  })
  other_amount!: number | null;
}

export class BillsOutsideLimitsResponseDto {
  @ApiProperty({ type: [BillOutsideLimitsItemDto] })
  data!: BillOutsideLimitsItemDto[];

  @ApiProperty({ type: PaginationMetaDto })
  meta!: PaginationMetaDto;

  @ApiProperty({ enum: LimitPeriodType, example: LimitPeriodType.MONTHLY })
  period_type!: LimitPeriodType;

  @ApiProperty({
    example: '2026-11-01',
    format: 'date',
    description: 'First day of the period (inclusive)',
  })
  start!: string;

  @ApiProperty({
    example: '2026-12-01',
    format: 'date',
    description:
      'First day after the period (exclusive), as in the limits report',
  })
  end!: string;

  @ApiProperty({
    example: 87.3,
    description:
      'Sum of the lines outside limits over every page of the filters, in household_currency, rounded as the limits report does; equals other_spent of the report for the period without other filters. Lines without a rate are left out',
  })
  other_total!: number;

  @ApiProperty({ enum: Currency, description: 'Currency of every amount here' })
  household_currency!: Currency;

  @ApiProperty({
    example: 0,
    description:
      'Lines outside limits left out of other_total for lack of a rate',
  })
  unconverted_lines!: number;
}
