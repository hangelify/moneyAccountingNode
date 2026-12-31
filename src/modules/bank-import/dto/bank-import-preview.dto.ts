import { ApiProperty, OmitType } from '@nestjs/swagger';
import { BankImportStatus } from '../../../types/bank-import-status.enum';
import { BankTransactionType } from '../../../types/bank-transaction-type.enum';
import { BillSource } from '../../../types/bill-source.enum';
import { Currency } from '../../../types/currency.enum';
import { MarketCategorySource } from '../../../types/market-category-source.enum';
import { type MatchReason, PossibleDuplicateDto } from '../../bill';
import { MarketCategoryDto } from '../../market';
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

/** A bill of the household that seems to be the same purchase (HAN-80). */
export class CandidateBillDto extends OmitType(PossibleDuplicateDto, [
  'match',
  'source',
  'reasons',
] as const) {
  @ApiProperty({
    enum: BillSource,
    description: 'Never bank: an operation has made that bill already',
  })
  source!: BillSource;

  @ApiProperty({
    isArray: true,
    enum: [
      'same_amount',
      'amount_above_bill',
      'same_market',
      'other_market',
      'unknown_market',
    ],
    description:
      'What was compared: the sum, then the shop. same_amount: the sum of the purchase, or the debited one with a fee in the currency of the account; amount_above_bill: up to 15% more than the bill, as with a tip',
  })
  reasons!: MatchReason[];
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
    type: CandidateBillDto,
    nullable: true,
    description:
      'The bill the purchase seems to be already, looked for at every read; null outside linked and maybe_linked',
  })
  candidate_bill!: CandidateBillDto | null;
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
    description: 'Expenses no bill was found for: they will become bills',
  })
  new!: PreviewGroupDto;

  @ApiProperty({
    type: PreviewGroupDto,
    description:
      'Expenses that are bills already: the sum and the shop are the same. Their status is still new',
  })
  linked!: PreviewGroupDto;

  @ApiProperty({
    type: PreviewGroupDto,
    description:
      'Expenses that may be bills already, which only the user can tell. Their status is still new',
  })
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

export class SimilarShopDto {
  @ApiProperty({ format: 'uuid' })
  market_id!: string;

  @ApiProperty({ example: 'Linella' })
  name!: string;

  @ApiProperty({
    minimum: 0.5,
    maximum: 1,
    example: 0.8,
    description: 'How alike the names are, rounded to hundredths',
  })
  score!: number;

  @ApiProperty({
    type: MarketCategoryDto,
    nullable: true,
    description:
      'The category the shop remembers, which its expenses get once it is chosen; null without a live one',
  })
  category!: MarketCategoryDto | null;
}

export class UnknownShopDto {
  @ApiProperty({
    example: 'Linela',
    description: "The bank's text cleaned up, as merchant in its rows",
  })
  name!: string;

  @ApiProperty({
    type: [String],
    format: 'uuid',
    description:
      'Its expenses in the statement, already_imported and skipped ones too',
  })
  row_ids!: string[];

  @ApiProperty({
    type: [SimilarShopDto],
    maxItems: 3,
    description:
      'Shops of the household with a similar name, best first; may be empty. None is preselected',
  })
  similar!: SimilarShopDto[];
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

  @ApiProperty({
    type: [UnknownShopDto],
    description:
      'Every shop the household does not know, in the order of the statement, those without similar ones too. Confirming creates each, unless its shops field links it to a shop of the household',
  })
  unknown_shops!: UnknownShopDto[];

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
