import { ApiProperty } from '@nestjs/swagger';
import { Currency } from '../../../types/currency.enum';
import { LimitPeriodType } from '../../../types/limit-period-type.enum';
import { BillListItemDto } from './bill-response.dto';
import { PaginationMetaDto } from './bill-list-response.dto';
import { BillsCategoryRefDto } from './bills-by-category-response.dto';

export class BillByGroupItemDto extends BillListItemDto {
  @ApiProperty({
    type: Number,
    nullable: true,
    example: 30,
    description:
      "Sum of the bill's lines counting against the group's limit (and in the category, when filtered), in household_currency at the official rate of bill_date; null when no rate is saved",
  })
  group_amount!: number | null;
}

export class BillsGroupRefDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Groceries' })
  name!: string;
}

export class BillsByGroupResponseDto {
  @ApiProperty({ type: [BillByGroupItemDto] })
  data!: BillByGroupItemDto[];

  @ApiProperty({ type: PaginationMetaDto })
  meta!: PaginationMetaDto;

  @ApiProperty({ type: BillsGroupRefDto })
  group!: BillsGroupRefDto;

  @ApiProperty({
    type: BillsCategoryRefDto,
    nullable: true,
    description:
      "The category of the filter; null without one and for category_id 'none'",
  })
  category!: BillsCategoryRefDto | null;

  @ApiProperty({ enum: LimitPeriodType })
  period_type!: LimitPeriodType;

  @ApiProperty({
    example: '2026-10-01',
    format: 'date',
    description: 'First day of the limit period',
  })
  start!: string;

  @ApiProperty({
    example: '2026-11-01',
    format: 'date',
    description: 'Day after the limit period (exclusive)',
  })
  end!: string;

  @ApiProperty({
    example: 312.5,
    description:
      "Sum of the group's lines over every page of the filters, in household_currency, rounded as the limits report does; lines without a rate are left out. With only the period as filter it equals the spent of the group's row in the limits report; with category_id, the spent of that row of the group's breakdown",
  })
  group_total!: number;

  @ApiProperty({ enum: Currency, description: 'Currency of every amount here' })
  household_currency!: Currency;

  @ApiProperty({
    example: 0,
    description: 'Group lines left out of group_total for lack of a rate',
  })
  unconverted_lines!: number;
}
