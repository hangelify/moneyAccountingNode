import { ApiProperty } from '@nestjs/swagger';
import { BankImportStatus } from '../../../types/bank-import-status.enum';
import type {
  StatementTotal,
  StatementWarning,
} from '../../../types/bank-statement-warning';
import { BankTransactionType } from '../../../types/bank-transaction-type.enum';
import { Currency } from '../../../types/currency.enum';
import { MarketCategorySource } from '../../../types/market-category-source.enum';
import { BankImportDto } from './bank-import-response.dto';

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
    description: 'Who chose it for the shop',
  })
  source!: MarketCategorySource;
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
      'The category remembered for the shop; null for anything but an expense',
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

const WARNING_KINDS: StatementWarning['kind'][] = [
  'unread_row',
  'total_mismatch',
  'total_missing',
];
const TOTALS: StatementTotal[] = ['out', 'in', 'fee'];

export class StatementWarningDto {
  @ApiProperty({
    enum: WARNING_KINDS,
    description:
      'unread_row: a line that is in no group (page, text); total_mismatch: the rows do not add up to the total the bank printed (total, expected, actual); total_missing: the bank printed no such total (total)',
  })
  kind!: StatementWarning['kind'];

  @ApiProperty({ required: false, example: 3 })
  page?: number;

  @ApiProperty({ required: false, description: 'As the bank printed it' })
  text?: string;

  @ApiProperty({ required: false, enum: TOTALS })
  total?: StatementTotal;

  @ApiProperty({
    required: false,
    example: '26932.60',
    description: 'As the bank printed it',
  })
  expected?: string;

  @ApiProperty({
    required: false,
    example: '24422.57',
    description: 'The sum of the rows that were read',
  })
  actual?: string;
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
