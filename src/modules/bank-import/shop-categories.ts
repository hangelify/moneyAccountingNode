import { cutText } from '../../common/utils/cut-text';
import { normalizeMerchant } from '../../common/utils/merchant-name';
import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import type { CategoryNumbering } from '../bill';
import type { KnownShops } from './bank-import-preview';
import type { ShopAnswer } from './shop-categorize.task';

/** Below it a suggestion has no category, as with a photo bill. */
export const MIN_CONFIDENCE = 0.6;
/** In one call of the AI. */
export const MAX_SHOPS = 300;
const MAX_NAME_LENGTH = 100;

export interface AskedShop {
  name: string;
  /** The import's expense rows of the shop the AI was not asked about, whatever their status. */
  rowIds: string[];
}

interface SuggestedTarget {
  category_id: string;
  sub_category_id?: string;
}

/** What a row gets once the AI was asked about its shop. */
export interface Suggestion {
  /** Of the row. */
  id: string;
  category_id: string | null;
  sub_category_id: string | null;
  confidence: number;
}

/** What the AI is sure enough about for a row; it may be deleted by now. */
export function suggestionOf({
  category,
  sub_category,
  category_confidence,
}: BankTransaction): SuggestedTarget | undefined {
  return category && (category_confidence ?? 0) >= MIN_CONFIDENCE
    ? { category_id: category.id, sub_category_id: sub_category?.id }
    : undefined;
}

/**
 * Every shop still to ask the AI about, most new rows first; `rows` are in
 * the order of the statement, which settles a tie. A call takes the first
 * MAX_SHOPS. The name is the bank's, never the one the household gave.
 */
export function shopsToAsk(
  rows: BankTransaction[],
  shops: KnownShops,
): AskedShop[] {
  const found = new Map<string, AskedShop & { newRows: number }>();
  for (const row of rows) {
    if (row.type !== BankTransactionType.EXPENSE) continue;
    if (row.category_confidence != null) continue;
    const cleaned = normalizeMerchant(row.raw_merchant);
    const known = shops.get(row.raw_merchant);
    if (!cleaned || known?.category) continue;

    const key = known ? `market ${known.market_id}` : `name ${cleaned.key}`;
    const shop = found.get(key) ?? {
      name: cutText(cleaned.display, MAX_NAME_LENGTH),
      rowIds: [],
      newRows: 0,
    };
    found.set(key, shop);
    shop.rowIds.push(row.id);
    if (row.status === BankTransactionStatus.NEW) shop.newRows++;
  }
  return [...found.values()]
    .filter(({ newRows }) => newRows > 0)
    .toSorted((a, b) => b.newRows - a.newRows)
    .map(({ name, rowIds }) => ({ name, rowIds }));
}

/**
 * One per row of every shop in `asked`, which are numbered from 1 in their
 * order. The first usable answer about a shop counts; a shop without one gets
 * confidence 0, so that it is not asked about again.
 */
export function readAnswers(
  asked: AskedShop[],
  answers: ShopAnswer[],
  numbering: CategoryNumbering,
): Suggestion[] {
  const targets = new Map<number, Omit<Suggestion, 'id'>>();
  for (const answer of answers) {
    const [shop, number, percent] = answer;
    if (shop === undefined || number === undefined || percent === undefined) {
      continue;
    }
    if (answer.length !== 3 || !answer.every(Number.isInteger)) continue;
    if (!targets.has(shop)) {
      targets.set(shop, toTarget(number, percent, numbering));
    }
  }
  return asked.flatMap(({ rowIds }, index) => {
    const target = targets.get(index + 1) ?? NO_TARGET;
    return rowIds.map((id) => ({ id, ...target }));
  });
}

const NO_TARGET: Omit<Suggestion, 'id'> = {
  category_id: null,
  sub_category_id: null,
  confidence: 0,
};

function toTarget(
  number: number,
  percent: number,
  { subByNumber, categoryByNumber }: CategoryNumbering,
): Omit<Suggestion, 'id'> {
  if (percent < 0 || percent > 100) return NO_TARGET;
  const confidence = percent / 100;
  if (confidence < MIN_CONFIDENCE) return { ...NO_TARGET, confidence };
  const sub = subByNumber.get(number);
  const category = sub?.category ?? categoryByNumber.get(number);
  return {
    category_id: category?.id ?? null,
    sub_category_id: sub?.id ?? null,
    confidence,
  };
}
