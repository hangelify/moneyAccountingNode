import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import type { ChargeToMatch } from '../bill';
import type { KnownShops } from './bank-import-preview';

/** The new purchases as they are compared with bills, in the order of `rows`. */
export function chargesOf(
  rows: BankTransaction[],
  shops: KnownShops,
): ChargeToMatch[] {
  return rows
    .filter(
      ({ type, status }) =>
        type === BankTransactionType.EXPENSE &&
        status === BankTransactionStatus.NEW,
    )
    .map((row) => ({
      id: row.id,
      amount: row.amount,
      currency: row.currency,
      original_amount: row.original_amount,
      original_currency: row.original_currency,
      operation_date: row.operation_date,
      booking_date: row.booking_date,
      raw_merchant: row.raw_merchant,
      market_id: shops.get(row.raw_merchant)?.market_id,
    }));
}
