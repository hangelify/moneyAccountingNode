import { ApiProperty } from '@nestjs/swagger';
import { BankCode } from '../../../types/bank-code.enum';
import { BankImportErrorCode } from '../../../types/bank-import-error.enum';
import { BankImportStatus } from '../../../types/bank-import-status.enum';
import { BankStatementFormat } from '../../../types/bank-statement-format.enum';
import { BankTransactionStatus } from '../../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../../types/bank-transaction-type.enum';
import { Currency } from '../../../types/currency.enum';
import { StatementWarningDto } from './statement-warning.dto';

class BankImportUserDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Jane' })
  first_name!: string;
}

export class BankImportDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    enum: BankCode,
    nullable: true,
    description:
      'Null while the file is being read and when it is not a statement of a known bank',
  })
  bank!: BankCode | null;

  @ApiProperty({ enum: BankStatementFormat })
  format!: BankStatementFormat;

  @ApiProperty({
    enum: BankImportStatus,
    description:
      'processing: the file is being read; pending: waits for the user to confirm it',
  })
  status!: BankImportStatus;

  @ApiProperty({
    enum: BankImportErrorCode,
    nullable: true,
    description: 'Set exactly when status is failed',
  })
  error_code!: BankImportErrorCode | null;

  @ApiProperty({
    type: BankImportUserDto,
    nullable: true,
    description: 'Who uploaded the file; null once the account is gone',
  })
  created_by!: BankImportUserDto | null;

  @ApiProperty({ format: 'date-time' })
  created_at!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  confirmed_at!: string | null;

  @ApiProperty({ example: 42, description: 'Rows of the statement' })
  total!: number;

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'integer' },
    description: 'Rows by status; every status is present',
    example: {
      new: 30,
      created: 0,
      linked: 0,
      already_imported: 8,
      skipped: 4,
      skipped_by_user: 0,
    },
  })
  counts!: Record<BankTransactionStatus, number>;
}

export class BankImportTransactionDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 0, description: '0-based order in the statement' })
  row_index!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '1234',
    description: 'Last 4 characters of the account or card number',
  })
  account_mask!: string | null;

  @ApiProperty({ example: '2026-06-05' })
  operation_date!: string;

  @ApiProperty({ type: String, nullable: true, example: '2026-06-07' })
  booking_date!: string | null;

  @ApiProperty({
    example: '-55.69',
    description: 'What the account was charged (negative) or credited',
  })
  amount!: string;

  @ApiProperty({ enum: Currency })
  currency!: Currency;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '-2.80',
    description: 'The amount in the currency of the purchase',
  })
  original_amount!: string | null;

  @ApiProperty({ enum: Currency, nullable: true })
  original_currency!: Currency | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '1.50',
    description: "The bank's fee, already included in amount for maib",
  })
  fee!: string | null;

  @ApiProperty({
    example: 'LINELLA 222',
    description:
      'As the bank printed it; empty for anything but an expense some time after the import is confirmed (30 days by default)',
  })
  raw_merchant!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'As the bank printed it; may name a person, so it becomes null some time after the import is confirmed (30 days by default)',
  })
  raw_description!: string | null;

  @ApiProperty({ enum: BankTransactionType })
  type!: BankTransactionType;

  @ApiProperty({ enum: BankTransactionStatus })
  status!: BankTransactionStatus;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'The bill created from it or linked to it; it may have been moved to another household since',
  })
  bill_id!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'With already_imported: the same transaction in an earlier import',
  })
  duplicate_of_id!: string | null;
}

export class BankImportDetailDto extends BankImportDto {
  @ApiProperty({
    type: [BankImportTransactionDto],
    description: 'In the order of the statement; empty once cancelled',
  })
  transactions!: BankImportTransactionDto[];

  @ApiProperty({
    type: [StatementWarningDto],
    description:
      'What to check in the statement, in any status; the text of unread rows is removed some time after the import is confirmed (30 days by default), and at once when it is cancelled',
  })
  warnings!: StatementWarningDto[];
}

export class ImportNotCancellableDto {
  @ApiProperty({ example: 409 })
  statusCode!: number;

  @ApiProperty({ example: 'A confirmed import cannot be cancelled' })
  message!: string;

  @ApiProperty({ enum: ['not_cancellable'] })
  reason!: 'not_cancellable';

  @ApiProperty({
    enum: [BankImportStatus.CONFIRMED, BankImportStatus.FAILED],
  })
  status!: BankImportStatus;
}
