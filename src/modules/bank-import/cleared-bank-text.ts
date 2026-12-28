/**
 * SQL values that clear the personal data of a statement row: the bank's
 * text of anything but spending may name a person. `row` is the alias of
 * bank_transactions in the query.
 */
export function clearedBankText(row: string): {
  raw_merchant: string;
  raw_description: string;
  balance_after: string;
} {
  return {
    raw_merchant: `case when ${row}.type = 'expense' then ${row}.raw_merchant else '' end`,
    raw_description: 'null',
    balance_after: 'null',
  };
}
