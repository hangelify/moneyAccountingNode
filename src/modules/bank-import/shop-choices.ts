import type { BankTransaction } from '../../entities/bank-transaction.entity';
import type { ManualBatchRowErrorDto } from '../bill';
import type { KnownShops } from './bank-import-preview';
import type { ImportShopDto } from './dto/confirm-bank-import.dto';
import { shopKey } from './unknown-shops';

export type NameLinks = { marketId: string; name: string }[];

/** A row with the key of its shop, if it has one. */
interface ShopRow {
  row: BankTransaction;
  shop: string | undefined;
}

export interface ShopChoices {
  /** The names to record; none for a shop that gets no bill. */
  links: NameLinks;
  /** `field` is `shops.transaction_id` or `shops.market_id`, `index` the place in `choices`. */
  errors: ManualBatchRowErrorDto[];
}

/**
 * Which of the bank's names the chosen shops are to remember (HAN-297). The
 * messages leave the bank's text out: it may name a person.
 */
export function planShopChoices(args: {
  rows: BankTransaction[];
  /** What every purchase text of `rows` leads to now. */
  shops: KnownShops;
  /** Which of the chosen markets are live. */
  live: Set<string>;
  /** Ids of the rows that become bills. */
  billed: Set<string>;
  choices: ImportShopDto[];
}): ShopChoices {
  const { rows, shops, live, billed, choices } = args;
  const byId = new Map(
    rows.map((row) => [row.id, { row, shop: shopKey(row) }] as const),
  );
  /** The market chosen for each shop, by the shop's key. */
  const chosen = new Map<string, string>();
  const errors: ManualBatchRowErrorDto[] = [];
  for (const [index, { transaction_id, market_id }] of choices.entries()) {
    const found = byId.get(transaction_id);
    const message = refusalOf(found, market_id, { shops, chosen });
    if (message) errors.push({ index, field: 'shops.transaction_id', message });
    if (!live.has(market_id)) {
      errors.push({
        index,
        field: 'shops.market_id',
        message: 'Market not found',
      });
    }
    const shop = found?.shop;
    if (shop !== undefined && !chosen.has(shop)) chosen.set(shop, market_id);
  }
  // A text that leads to a market already needs no name.
  const unknown = [...byId.values()].filter(
    ({ row }) => billed.has(row.id) && !shops.has(row.raw_merchant),
  );
  return { links: errors.length > 0 ? [] : linksOf(unknown, chosen), errors };
}

/** Each text of the shops that have a market chosen, once. */
function linksOf(rows: ShopRow[], chosen: Map<string, string>): NameLinks {
  const links = new Map<string, string>();
  for (const { row, shop } of rows) {
    const marketId = shop === undefined ? undefined : chosen.get(shop);
    if (marketId !== undefined) links.set(row.raw_merchant, marketId);
  }
  return [...links].map(([name, marketId]) => ({ marketId, name }));
}

/** Why an entry cannot be about this row; nothing when it can. */
function refusalOf(
  found: ShopRow | undefined,
  marketId: string,
  { shops, chosen }: { shops: KnownShops; chosen: Map<string, string> },
): string | undefined {
  if (!found) return 'Not a row of this import';
  if (found.shop === undefined) return 'The row has no shop';
  if (chosen.has(found.shop)) return 'The shop has an entry already';
  const known = shops.get(found.row.raw_merchant);
  return known && known.market_id !== marketId
    ? 'The name leads to another shop already'
    : undefined;
}
