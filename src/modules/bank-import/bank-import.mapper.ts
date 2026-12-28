import type { BankImport } from '../../entities/bank-import.entity';
import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import type {
  BankImportDto,
  BankImportTransactionDto,
} from './dto/bank-import-response.dto';

export type RowCounts = Record<BankTransactionStatus, number>;

export function noRows(): RowCounts {
  return {
    [BankTransactionStatus.NEW]: 0,
    [BankTransactionStatus.CREATED]: 0,
    [BankTransactionStatus.LINKED]: 0,
    [BankTransactionStatus.ALREADY_IMPORTED]: 0,
    [BankTransactionStatus.SKIPPED]: 0,
    [BankTransactionStatus.SKIPPED_BY_USER]: 0,
  };
}

export function countByStatus(rows: BankTransaction[]): RowCounts {
  const counts = noRows();
  for (const { status } of rows) counts[status]++;
  return counts;
}

/** `created_by` must be loaded. The file's hash is left out on purpose. */
export function toImportDto(
  source: BankImport,
  counts: RowCounts,
): BankImportDto {
  return {
    id: source.id,
    bank: source.bank ?? null,
    format: source.format,
    status: source.status,
    error_code: source.error_code ?? null,
    created_by: source.created_by
      ? {
          id: source.created_by.id,
          first_name: source.created_by.first_name,
        }
      : null,
    created_at: source.created_at.toISOString(),
    confirmed_at: source.confirmed_at?.toISOString() ?? null,
    total: Object.values(counts).reduce((sum, n) => sum + n, 0),
    counts,
  };
}

/** Leaves out the fingerprint, the bank's id and the account balance. */
export function toTransactionDto(
  row: BankTransaction,
): BankImportTransactionDto {
  return {
    id: row.id,
    row_index: row.row_index,
    account_mask: row.account_mask ?? null,
    operation_date: row.operation_date,
    booking_date: row.booking_date ?? null,
    amount: row.amount,
    currency: row.currency,
    original_amount: row.original_amount ?? null,
    original_currency: row.original_currency ?? null,
    fee: row.fee ?? null,
    raw_merchant: row.raw_merchant,
    raw_description: row.raw_description ?? null,
    type: row.type,
    status: row.status,
    bill_id: row.bill?.id ?? null,
    duplicate_of_id: row.duplicate_of?.id ?? null,
  };
}
