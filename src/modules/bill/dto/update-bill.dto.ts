import {
  IsBoolean,
  IsUUID,
  IsEnum,
  IsNumber,
  IsString,
  IsOptional,
  IsPositive,
  Max,
  Length,
  Matches,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  ValidateNested,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Currency } from '../../../types/currency.enum';
import { MAX_MONEY_AMOUNT } from '../../../common/utils/money.util';
import { IsCalendarDate } from '../../../common/validators/is-calendar-date';
import { MaxDecimalPlaces } from '../../../common/validators/max-decimal-places';
import {
  MAX_FISCAL_ID_LENGTH,
  PURCHASE_TIME_PATTERN,
} from '../tasks/schemas/parsed-bill.schema';
import { MAX_BILL_DESCRIPTION_LENGTH, MAX_BILL_ITEMS } from './create-bill.dto';
import { ConfirmBillItemDto, NewMarketDto } from './confirm-bill.dto';

const LINE_SHORTCUT =
  'Manual or bank bill with one line only; edits that line. Not together with items.';

export class UpdateBillDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Use an existing market; null unlinks the market. Not together with new_market',
    nullable: true,
  })
  @IsUUID()
  @IsOptional()
  market_id?: string | null;

  @ApiPropertyOptional({
    type: NewMarketDto,
    description:
      'Auto find-or-create a market by name; not together with market_id',
  })
  @ValidateNested()
  @Type(() => NewMarketDto)
  @IsOptional()
  new_market?: NewMarketDto;

  @ApiPropertyOptional({ example: '2026-05-19', format: 'date' })
  @IsCalendarDate()
  @IsOptional()
  bill_date?: string;

  @ApiPropertyOptional({ enum: Currency })
  @IsEnum(Currency)
  @IsOptional()
  currency?: Currency;

  @ApiPropertyOptional({ example: 23.45 })
  @IsNumber()
  @MaxDecimalPlaces(2)
  @IsPositive()
  @Max(MAX_MONEY_AMOUNT)
  @IsOptional()
  total_amount?: number;

  @ApiPropertyOptional({ maxLength: MAX_BILL_DESCRIPTION_LENGTH })
  @IsString()
  @MaxLength(MAX_BILL_DESCRIPTION_LENGTH)
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({
    example: 'J403001234',
    description: 'Cash register / fiscal device id printed on the receipt',
  })
  @IsString()
  @Length(1, MAX_FISCAL_ID_LENGTH)
  @IsOptional()
  fiscal_register_id?: string;

  @ApiPropertyOptional({
    example: '0042',
    description: 'Receipt number printed on the receipt',
  })
  @IsString()
  @Length(1, MAX_FISCAL_ID_LENGTH)
  @IsOptional()
  fiscal_receipt_number?: string;

  @ApiPropertyOptional({ example: '14:05', description: 'HH:MM, 24-hour' })
  @IsString()
  @Matches(PURCHASE_TIME_PATTERN)
  @IsOptional()
  purchase_time?: string;

  @ApiPropertyOptional({
    type: [ConfirmBillItemDto],
    minItems: 1,
    maxItems: MAX_BILL_ITEMS,
    description:
      'Replaces the bill lines: a line with id is updated in place, one without is added, lines left out are removed. Omit to keep the lines.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_BILL_ITEMS)
  @ValidateNested({ each: true })
  @Type(() => ConfirmBillItemDto)
  @IsOptional()
  items?: ConfirmBillItemDto[];
  @ApiPropertyOptional({
    format: 'uuid',
    description: `${LINE_SHORTCUT} Moves the line to this category; a sub-category of another category is dropped.`,
  })
  @IsUUID()
  @IsOptional()
  category_id?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    nullable: true,
    description: `${LINE_SHORTCUT} Sets the sub-category and with it the category; null drops the sub-category.`,
  })
  @ValidateIf((o: UpdateBillDto) => o.sub_category_id !== null)
  @IsUUID()
  @IsOptional()
  sub_category_id?: string | null;

  @ApiPropertyOptional({
    example: 'coffee',
    description: `${LINE_SHORTCUT} The line name.`,
  })
  @IsString()
  @Length(1, 255)
  @IsOptional()
  note?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    nullable: true,
    description: `${LINE_SHORTCUT} Manual group of the line; null resets it to the category's group.`,
  })
  @ValidateIf((o: UpdateBillDto) => o.group_id !== null)
  @IsUUID()
  @IsOptional()
  group_id?: string | null;

  @ApiPropertyOptional({
    description:
      "Bank bill with one line and a market only: the line's category after this edit becomes the category of the market's future bank expenses.",
  })
  @IsBoolean()
  @IsOptional()
  remember_category?: boolean;
}
