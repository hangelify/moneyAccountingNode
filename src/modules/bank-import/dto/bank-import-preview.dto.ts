import { ApiProperty } from '@nestjs/swagger';
import { BankImportStatus } from '../../../types/bank-import-status.enum';
import { BankTransactionType } from '../../../types/bank-transaction-type.enum';
import { Currency } from '../../../types/currency.enum';
import { MarketCategorySource } from '../../../types/market-category-source.enum';
import { BankImportDto } from './bank-import-response.dto';
import { StatementWarningDto } from './statement-warning.dto';

export class PreviewTotalsDto {
  @ApiProperty({ example: 48 })
  count!: number;

  @ApiProperty({
    example: '-67254.50',
    description: 'What was spent: signed, in the currency of the account',
  })
  sum_out!: string;

  @ApiProperty({
    example: '264936.00',
    description: 'What was received: signed, in the currency of the account',
  })
  sum_in!: string;
}

export class PreviewCategoryDto {
  @ApiProperty({ format: 'uuid' })
  category_id!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  sub_category_id!: string | null;

  @ApiProperty({
    enum: MarketCategorySource,
    description:
      'Who chose it for the shop; ai for a suggestion too, which the shop remembers once the import is confirmed',
  })
  source!: MarketCategorySource;

  @ApiProperty({
    type: Number,
    minimum: 0.6,
    maximum: 1,
    nullable: true,
    example: 0.85,
    description:
      'How sure the AI is of its suggestion; null for a category the shop remembers',
  })
  confidence!: number | null;
}

export class PreviewRowDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: BankTransactionType })
  type!: BankTransactionType;

  @ApiProperty({ example: '2026-06-05' })
  operation_date!: string;

  @ApiProperty({ type: String, nullable: true, example: '2026-06-07' })
  booking_date!: string | null;

  @ApiProperty({
    example: '-831.16',
    description: 'Signed, in the currency of the account',
  })
  amount!: string;

  @ApiProperty({ enum: Currency })
  currency!: Currency;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '-40.70',
    description:
      'The amount in the currency of the purchase, when it differs from what the account was charged',
  })
  original_amount!: string | null;

  @ApiProperty({ enum: Currency, nullable: true })
  original_currency!: Currency | null;

  @ApiProperty({
    example: 'Linella',
    description:
      "For an expense the name the shop has in the household, or the bank's text cleaned up when the shop is new; for anything else the bank's text as printed",
  })
  merchant!: string;

  @ApiProperty({
    type: PreviewCategoryDto,
    nullable: true,
    description:
      'The category the shop remembers, else the one the AI suggests; null for anything but an expense',
  })
  category!: PreviewCategoryDto | null;

  @ApiProperty({
    type: 'object',
    additionalProperties: false,
    nullable: true,
    description: 'Always null for now: bills are not matched yet',
  })
  candidate_bill!: null;
}

export class PreviewGroupDto extends PreviewTotalsDto {
  @ApiProperty({
    type: [PreviewRowDto],
    description: 'In the order of the statement',
  })
  rows!: PreviewRowDto[];
}

export class PreviewTypeTotalsDto extends PreviewTotalsDto {
  @ApiProperty({ enum: BankTransactionType })
  type!: BankTransactionType;
}

export class SkippedPreviewGroupDto extends PreviewGroupDto {
  @ApiProperty({
    type: [PreviewTypeTotalsDto],
    description: 'The same totals for each type present in the group',
  })
  by_type!: PreviewTypeTotalsDto[];
}

export class PreviewGroupsDto {
  @ApiProperty({
    type: PreviewGroupDto,
    description: 'Expenses that will become bills',
  })
  new!: PreviewGroupDto;

  @ApiProperty({ type: PreviewGroupDto, description: 'Empty for now' })
  linked!: PreviewGroupDto;

  @ApiProperty({ type: PreviewGroupDto, description: 'Empty for now' })
  maybe_linked!: PreviewGroupDto;

  @ApiProperty({
    type: PreviewGroupDto,
    description: 'Came with a statement confirmed earlier',
  })
  already_imported!: PreviewGroupDto;

  @ApiProperty({
    type: SkippedPreviewGroupDto,
    description: 'Not spending, or skipped by the user',
  })
  skipped!: SkippedPreviewGroupDto;
}

export class BankImportPreviewDto extends BankImportDto {
  @ApiProperty({
    enum: Currency,
    nullable: true,
    description: 'The currency of the account; null for a statement of no rows',
  })
  currency!: Currency | null;

  @ApiProperty({
    type: [StatementWarningDto],
    description: 'What to check before trusting the rows',
  })
  warnings!: StatementWarningDto[];

  @ApiProperty({
    type: 'integer',
    example: 0,
    description:
      'New shops the AI was not asked about yet. Call POST :id/categorize while it is over 0, and stop at an error',
  })
  unasked_shops!: number;

  @ApiProperty({ type: PreviewGroupsDto })
  groups!: PreviewGroupsDto;
}

export class ImportNotPendingDto {
  @ApiProperty({ example: 409 })
  statusCode!: number;

  @ApiProperty({ example: 'A confirmed import has no preview' })
  message!: string;

  @ApiProperty({ enum: ['not_pending'] })
  reason!: 'not_pending';

  @ApiProperty({
    enum: Object.values(BankImportStatus).filter(
      (status) => status !== BankImportStatus.PENDING,
    ),
  })
  status!: BankImportStatus;
}
