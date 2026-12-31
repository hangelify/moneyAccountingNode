import { normalizeMerchant } from '../../common/utils/merchant-name';
import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import type { KnownShops } from './bank-import-preview';

export interface UnknownShop {
  /** The cleaned name, else the bank's text: `merchant` of its rows. */
  name: string;
  /** The bank's text of its first row. */
  text: string;
  rowIds: string[];
}

/**
 * Which shop of a statement an expense is of, whether the household knows it
 * or not: one for all texts of a cleaned key, and a text of no words is a
 * shop of its own. None for a blank text or anything but an expense.
 */
export function shopKey({
  type,
  raw_merchant: text,
}: BankTransaction): string | undefined {
  if (type !== BankTransactionType.EXPENSE || text.trim() === '') {
    return undefined;
  }
  const cleaned = normalizeMerchant(text);
  return cleaned ? `name ${cleaned.key}` : `text ${text.toLowerCase()}`;
}

/**
 * The shops of the expenses whose text leads to no market, in the order of
 * `rows` (HAN-297).
 */
export function unknownShops(
  rows: BankTransaction[],
  shops: KnownShops,
): UnknownShop[] {
  const found = new Map<string, UnknownShop>();
  for (const row of rows) {
    const { id, raw_merchant: text } = row;
    const key = shopKey(row);
    if (key === undefined || shops.has(text)) continue;

    const shop = found.get(key) ?? {
      name: normalizeMerchant(text)?.display ?? text,
      text,
      rowIds: [],
    };
    found.set(key, shop);
    shop.rowIds.push(id);
  }
  return [...found.values()];
}
