import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDefined,
  IsEnum,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  Length,
  Max,
  ValidateBy,
  ValidateIf,
  ValidateNested,
  type ValidationArguments,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Currency } from '../../../types/currency.enum';
import { MAX_MONEY_AMOUNT } from '../../../common/utils/money.util';
import { IsCalendarDate } from '../../../common/validators/is-calendar-date';
import { MaxDecimalPlaces } from '../../../common/validators/max-decimal-places';
import { NotAfterTomorrow } from '../../../common/validators/not-after-tomorrow';

export const MAX_MANUAL_BATCH_ROWS = 50;
const MIN_MANUAL_PARTS = 2;
export const MAX_MANUAL_PARTS = 20;
/** The length of a bill line's `raw_name`, where the note is kept. */
const MAX_MANUAL_NOTE_LENGTH = 255;
const MAX_MANUAL_MARKET_NAME_LENGTH = 255;

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

const TARGET_MESSAGE =
  'Send sub_category_id, category_id, group_id or a combination';

/** True when the line names neither a category nor a group. */
const lacksTarget = (o: {
  sub_category_id?: string;
  category_id?: string;
  group_id?: string;
}): boolean =>
  o.sub_category_id != null || (o.category_id == null && o.group_id == null);

/** A row's own target is refused when the row is split into parts. */
const NotWithParts = (): PropertyDecorator =>
  ValidateBy({
    name: 'notWithParts',
    validator: {
      validate: (_: unknown, args?: ValidationArguments): boolean =>
        (args?.object as ManualBatchRowDto).parts == null,
      defaultMessage: () => '$property must not be sent with parts',
    },
  });

/** One part of a split row: one line of the row's bill (HAN-175). */
export class ManualBatchPartDto {
  @ApiPropertyOptional({ format: 'uuid', description: TARGET_MESSAGE })
  @ValidateIf(lacksTarget)
  @IsDefined({ message: TARGET_MESSAGE })
  @IsUUID()
  sub_category_id?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "The line's category; with a sub_category_id, the sub-category's category",
  })
  @IsUUID()
  @IsOptional()
  category_id?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Manual group of the line; with or without a category',
  })
  @IsUUID()
  @IsOptional()
  group_id?: string;

  @ApiProperty({ example: 1.5 })
  @IsNumber()
  @MaxDecimalPlaces(2)
  @IsPositive()
  @Max(MAX_MONEY_AMOUNT)
  amount!: number;

  @ApiPropertyOptional({
    example: 'milk',
    maxLength: MAX_MANUAL_NOTE_LENGTH,
    description:
      "The line's name; the row's note or the target's name when omitted",
  })
  @Transform(trim)
  @IsString()
  @Length(1, MAX_MANUAL_NOTE_LENGTH)
  @IsOptional()
  note?: string;
}

/**
 * One manual expense: it becomes a confirmed bill with one line, or with one
 * line per part when it is split (HAN-175).
 */
export class ManualBatchRowDto {
  @ApiProperty({
    example: '2026-11-09',
    format: 'date',
    description: 'At most tomorrow (Chisinau time)',
  })
  @IsCalendarDate()
  @NotAfterTomorrow()
  bill_date!: string;

  @ApiProperty({ example: 1.5 })
  @IsNumber()
  @MaxDecimalPlaces(2)
  @IsPositive()
  @Max(MAX_MONEY_AMOUNT)
  amount!: number;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "The line's category; with a sub_category_id, the sub-category's category. Not with parts",
  })
  @NotWithParts()
  @IsUUID()
  @IsOptional()
  category_id?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: `${TARGET_MESSAGE}, or parts. Not with parts`,
  })
  @NotWithParts()
  // A split row checks only that it sends no target; a row without parts
  // needs one.
  @ValidateIf((o: ManualBatchRowDto) =>
    o.parts != null ? o.sub_category_id != null : lacksTarget(o),
  )
  @IsDefined({ message: TARGET_MESSAGE })
  @IsUUID()
  sub_category_id?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Manual group of the line; with or without a category. Not with parts',
  })
  @NotWithParts()
  @IsUUID()
  @IsOptional()
  group_id?: string;

  @ApiPropertyOptional({
    type: [ManualBatchPartDto],
    minItems: MIN_MANUAL_PARTS,
    maxItems: MAX_MANUAL_PARTS,
    description:
      "Splits the row's amount: one bill, one line per part; the parts sum to amount",
  })
  @IsArray()
  @ArrayMinSize(MIN_MANUAL_PARTS)
  @ArrayMaxSize(MAX_MANUAL_PARTS)
  @ValidateNested({ each: true })
  @Type(() => ManualBatchPartDto)
  @IsOptional()
  parts?: ManualBatchPartDto[];

  @ApiPropertyOptional({
    example: 'coffee',
    maxLength: MAX_MANUAL_NOTE_LENGTH,
    description:
      "The line's name; the sub-category's or the category's name when omitted",
  })
  @Transform(trim)
  @IsString()
  @Length(1, MAX_MANUAL_NOTE_LENGTH)
  @IsOptional()
  note?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'A market of the household; not with market_name',
  })
  @IsUUID()
  @ValidateBy({
    name: 'notWithMarketName',
    validator: {
      validate: (_: unknown, args?: ValidationArguments): boolean =>
        (args?.object as ManualBatchRowDto).market_name == null,
      defaultMessage: () => 'Send market_id or market_name, not both',
    },
  })
  @IsOptional()
  market_id?: string;

  @ApiPropertyOptional({
    example: 'Kiosk',
    maxLength: MAX_MANUAL_MARKET_NAME_LENGTH,
    description:
      "The household's market of this name (ignoring case), created when there is none; not with market_id",
  })
  @Transform(trim)
  @IsString()
  @Length(1, MAX_MANUAL_MARKET_NAME_LENGTH)
  @IsOptional()
  market_name?: string;

  @ApiPropertyOptional({
    enum: Currency,
    description: "The household's currency when omitted",
  })
  @IsEnum(Currency)
  @IsOptional()
  currency?: Currency;
}

export class ManualBatchDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'A new key for each submit of the form; resending it returns the bills it saved',
  })
  @IsUUID()
  client_batch_id!: string;

  @ApiProperty({
    type: [ManualBatchRowDto],
    minItems: 1,
    maxItems: MAX_MANUAL_BATCH_ROWS,
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_MANUAL_BATCH_ROWS)
  @ValidateNested({ each: true })
  @Type(() => ManualBatchRowDto)
  rows!: ManualBatchRowDto[];
}
