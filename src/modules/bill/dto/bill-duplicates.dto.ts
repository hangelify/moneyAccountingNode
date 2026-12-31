import { IsOptional, IsUUID } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { IsCalendarDate } from '../../../common/validators/is-calendar-date';
import { BillSource } from '../../../types/bill-source.enum';
import { Currency } from '../../../types/currency.enum';
import type { DuplicateMatch, MatchReason } from '../bill-duplicates';

const MATCH_REASONS: MatchReason[] = [
  'same_amount',
  'amount_above_bill',
  'same_market',
  'other_market',
  'unknown_market',
];

export class PossibleDuplicateDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: '2026-10-03', description: 'YYYY-MM-DD' })
  bill_date!: string;

  @ApiProperty({ example: 412.5 })
  total_amount!: number;

  @ApiProperty({ enum: Currency, nullable: true })
  currency!: Currency | null;

  @ApiProperty({ example: 'Linella', nullable: true })
  market_name!: string | null;

  @ApiProperty({ example: 'Ana', nullable: true })
  created_by_name!: string | null;

  @ApiProperty({
    enum: BillSource,
    description: 'bank: made from an operation of a bank statement',
  })
  source!: BillSource;

  @ApiPropertyOptional({
    enum: ['fiscal', 'strong', 'weak'],
    description:
      'fiscal: same receipt ids; strong: same amount, date and market or time; weak: same amount and date. ' +
      'With a bank expense the dates may be days apart, from the day before the operation to the day after its booking, and the sum may differ by the fee (strong with the same market) or by a tip (weak)',
  })
  match?: DuplicateMatch;

  @ApiPropertyOptional({
    isArray: true,
    enum: MATCH_REASONS,
    description:
      'What was compared: the sum, then the shop. same_amount: the same sum, for a bank expense the one of the purchase or the debited one; amount_above_bill: the bank debited up to 15% more, as with a tip. Without a sum when only the receipt ids are the same',
  })
  reasons?: MatchReason[];
}

/** A bank expense that a receipt stands for (HAN-83). */
export class ReplacedBillDto extends OmitType(PossibleDuplicateDto, [
  'match',
  'reasons',
] as const) {}

export class MarkDuplicateDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'The bill this one is a copy of; when it is a duplicate itself, the link goes to its original',
  })
  @IsUUID()
  duplicate_of_id!: string;
}

export class DismissDuplicateDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'The other bill of the pair that is kept as a separate purchase',
  })
  @IsUUID()
  other_bill_id!: string;
}

export class DuplicateSuggestionsQueryDto {
  @ApiPropertyOptional({
    example: '2026-01-01',
    format: 'date',
    description:
      'Only pairs of bills with bill_date >= this date (YYYY-MM-DD). Omit to start from the beginning.',
  })
  @Transform(({ value }: { value: unknown }) =>
    value === '' ? undefined : value,
  )
  @IsOptional()
  @IsCalendarDate()
  date_from?: string;

  @ApiPropertyOptional({
    example: '2026-12-31',
    format: 'date',
    description:
      'Only pairs of bills with bill_date <= this date (YYYY-MM-DD). Omit for no upper bound.',
  })
  @Transform(({ value }: { value: unknown }) =>
    value === '' ? undefined : value,
  )
  @IsOptional()
  @IsCalendarDate()
  date_to?: string;
}

export class DuplicatePairDto {
  @ApiProperty({
    type: () => PossibleDuplicateDto,
    description: 'The bill with the smaller id of the pair',
  })
  @Type(() => PossibleDuplicateDto)
  bill!: PossibleDuplicateDto;

  @ApiProperty({ type: () => PossibleDuplicateDto })
  @Type(() => PossibleDuplicateDto)
  other!: PossibleDuplicateDto;

  @ApiProperty({ enum: ['fiscal', 'strong', 'weak'] })
  match!: DuplicateMatch;

  @ApiProperty({
    isArray: true,
    enum: MATCH_REASONS,
    description:
      'What was compared, as in possible_duplicates; the bills themselves have no reasons',
  })
  reasons!: MatchReason[];
}

export class DuplicateSuggestionsResponseDto {
  @ApiProperty({
    type: [DuplicatePairDto],
    description:
      'At most 100 pairs, best match first, then newest purchase first',
  })
  pairs!: DuplicatePairDto[];
}
