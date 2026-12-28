import type { BankCode } from '../../../types/bank-code.enum';
import type { BankStatementFormat } from '../../../types/bank-statement-format.enum';
import type { Currency } from '../../../types/currency.enum';

/** A processed operation; the fields are named as in BankTransaction. */
export interface ParsedOperation {
  /** Last 4 characters of the account or card; null in an unknown section. */
  account_mask: string | null;
  /** `YYYY-MM-DD` */
  operation_date: string;
  /** `YYYY-MM-DD` */
  booking_date: string;
  /** Signed: negative when the account was charged. */
  amount: string;
  /** The currency of the account. */
  currency: Currency;
  /** Signed; set when it differs from what the account was charged. */
  original_amount: string | null;
  original_currency: Currency | null;
  fee: string | null;
  balance_after: string;
  /** The description as printed; may name a person. */
  raw_merchant: string;
}

export type StatementTotal = 'out' | 'in' | 'fee';

/** What the user has to know before trusting the operations. */
export type StatementWarning =
  /** A line left out of the operations; the text may name a person. */
  | { kind: 'unread_row'; page: number; text: string }
  /** The operations do not add up to the total the bank printed. */
  | {
      kind: 'total_mismatch';
      total: StatementTotal;
      expected: string;
      actual: string;
    }
  | { kind: 'total_missing'; total: StatementTotal };

export interface ParsedStatement {
  bank: BankCode;
  format: BankStatementFormat;
  /** In the order of the statement, without the rows still in processing. */
  operations: ParsedOperation[];
  /** Unread rows in the order of the statement, then the totals. */
  warnings: StatementWarning[];
}
