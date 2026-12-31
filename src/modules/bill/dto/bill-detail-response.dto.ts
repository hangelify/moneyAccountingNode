import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { BillBankTransactionDto } from './bill-bank-transaction.dto';
import { BillResponseDto } from './bill-response.dto';
import { PossibleDuplicateDto, ReplacedBillDto } from './bill-duplicates.dto';
import { PaginationMetaDto } from './bill-list-response.dto';
import {
  CategoryRefDto,
  LineGroupRefDto,
  SubCategoryRefDto,
} from './parsed-bill-response.dto';
import { BillStatus } from '../../../types/bill-status.enum';
import { BillParseErrorCode } from '../../../types/bill-parse-error.enum';
import { BillExchangeRateDto } from './household-conversion.dto';

export class BillItemResponseDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Line id; send it back in confirm to update the line in place',
  })
  id!: string;

  @ApiProperty({ type: SubCategoryRefDto, nullable: true })
  sub_category!: SubCategoryRefDto | null;

  @ApiProperty({
    type: CategoryRefDto,
    nullable: true,
    description:
      "The line's category, set with or without a sub-category; null when the line has none",
  })
  category!: CategoryRefDto | null;

  @ApiProperty({
    type: LineGroupRefDto,
    nullable: true,
    description:
      "The line's group: its manual group, else its category's group; null with neither",
  })
  group!: LineGroupRefDto | null;

  @ApiProperty({ example: 2 })
  product_count!: number;

  @ApiProperty({ example: 8.99 })
  amount!: number;

  @ApiPropertyOptional({ example: 1.234 })
  product_weight?: number;

  @ApiProperty({
    example: 'BREAD 500G',
    description: 'Product name as printed on the receipt',
  })
  raw_name!: string;

  @ApiPropertyOptional({ example: 'kg', enum: ['kg', 'g', 'l', 'ml', 'piece'] })
  unit?: string;

  @ApiPropertyOptional({ example: 8.99 })
  price_per_unit?: number;

  @ApiPropertyOptional({
    example: 0.92,
    description: 'AI categorization confidence (0..1)',
  })
  category_confidence?: number;

  @ApiPropertyOptional({ description: 'Why the AI picked the sub-category' })
  category_reasoning?: string;
}

export class BillDetailResponseDto extends BillResponseDto {
  @ApiProperty({ enum: BillStatus, enumName: 'BillStatus' })
  status!: BillStatus;

  @ApiProperty({
    enum: BillParseErrorCode,
    enumName: 'BillParseErrorCode',
    nullable: true,
    description: 'Why the photo could not be parsed; set only on failed bills',
  })
  parse_error_code!: BillParseErrorCode | null;

  @ApiProperty({ nullable: true, example: 'The image is not a receipt' })
  parse_error_message!: string | null;

  @ApiPropertyOptional({
    example: 'LIDL DISCOUNT SRL',
    description: 'Store name as read from the receipt',
  })
  market_name_raw?: string;

  @ApiProperty({
    description:
      'True when no date was read from the receipt and bill_date is the upload day',
  })
  bill_date_inferred!: boolean;

  @ApiProperty({ nullable: true, example: 'J403001234' })
  fiscal_register_id!: string | null;

  @ApiProperty({ nullable: true, example: '0042' })
  fiscal_receipt_number!: string | null;

  @ApiProperty({ nullable: true, example: '14:05', description: 'HH:MM' })
  purchase_time!: string | null;

  @ApiProperty({ type: [BillItemResponseDto] })
  items!: BillItemResponseDto[];

  @ApiPropertyOptional({
    type: BillExchangeRateDto,
    nullable: true,
    description:
      'Rate used for household_amount; null when the bill is in the household currency or cannot be converted',
  })
  exchange_rate?: BillExchangeRateDto | null;

  @ApiPropertyOptional({
    type: [PossibleDuplicateDto],
    description:
      'Other confirmed bills that may be the same purchase; a bank expense may be days apart and have a fee or a tip on top. Set on get, create, confirm and update of one bill; empty for a bill marked as a duplicate; absent in the draft list',
  })
  possible_duplicates?: PossibleDuplicateDto[];

  @ApiPropertyOptional({
    type: PossibleDuplicateDto,
    nullable: true,
    description:
      'The original bill when this bill was marked as its duplicate, otherwise null; absent in the draft list',
  })
  duplicate_of?: PossibleDuplicateDto | null;

  @ApiPropertyOptional({
    type: BillBankTransactionDto,
    nullable: true,
    description:
      'The bank statement row behind the bill: its own, or that of a bill marked as its duplicate; null when there is none. Set on get, create, confirm, update, mark and unmark of one bill; absent in lists',
  })
  bank_transaction?: BillBankTransactionDto | null;

  @ApiPropertyOptional({
    type: ReplacedBillDto,
    nullable: true,
    description:
      'The bank expense this bill replaced: a live bank bill marked as its duplicate, the first when there are several; undo with unmark-duplicate of that bill. Null for a draft, a duplicate and a bank bill. Set wherever bank_transaction is',
  })
  replaced_bill?: ReplacedBillDto | null;
}

export class DraftListResponseDto {
  @ApiProperty({ type: [BillDetailResponseDto] })
  data!: BillDetailResponseDto[];

  @ApiProperty({ type: PaginationMetaDto })
  meta!: PaginationMetaDto;
}

export class DraftImageResponseDto {
  @ApiProperty({
    example:
      'https://s3.example.com/receipts/ai/images/abc.jpg?X-Amz-Signature=...',
    description: 'Presigned GET URL of the receipt photo',
  })
  url!: string;

  @ApiProperty({ example: 300, description: 'Seconds the URL stays valid' })
  expires_in!: number;
}
