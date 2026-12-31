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
 * The shops of the expenses whose text leads to no market, in the order of
 * `rows`; one for all texts of a key (HAN-297). A text of no words is a shop
 * of its own, a blank one is none.
 */
export function unknownShops(
  rows: BankTransaction[],
  shops: KnownShops,
): UnknownShop[] {
  const found = new Map<string, UnknownShop>();
  for (const { id, type, raw_merchant: text } of rows) {
    if (type !== BankTransactionType.EXPENSE) continue;
    if (text.trim() === '' || shops.has(text)) continue;

    const cleaned = normalizeMerchant(text);
    const key = cleaned ? `name ${cleaned.key}` : `text ${text.toLowerCase()}`;
    const shop = found.get(key) ?? {
      name: cleaned?.display ?? text,
      text,
      rowIds: [],
    };
    found.set(key, shop);
    shop.rowIds.push(id);
  }
  return [...found.values()];
}
