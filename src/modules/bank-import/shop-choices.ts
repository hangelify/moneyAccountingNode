import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import type { ManualBatchRowErrorDto } from '../bill';
import type { KnownShops } from './bank-import-preview';
import type { ImportShopDto } from './dto/confirm-bank-import.dto';
import { type UnknownShop, unknownShops } from './unknown-shops';

export interface ShopChoices {
  /** The names to record; none for a shop that gets no bill. */
  links: { marketId: string; name: string }[];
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
  const byId = new Map(rows.map((row) => [row.id, row]));
  const unknown = new Map(
    unknownShops(rows, shops).flatMap((shop) =>
      shop.rowIds.map((id) => [id, shop] as const),
    ),
  );
  const links: ShopChoices['links'] = [];
  const errors: ManualBatchRowErrorDto[] = [];
  /** Unknown shops, and the markets that known texts lead to. */
  const chosen = new Set<UnknownShop | string>();

  for (const [index, { transaction_id, market_id }] of choices.entries()) {
    const row = byId.get(transaction_id);
    const market = row && marketOf(row, shops);
    const shop = market ?? unknown.get(transaction_id);
    const refusal = refusalOf({ row, shop, market, market_id, chosen });
    if (refusal) {
      errors.push({ index, field: 'shops.transaction_id', message: refusal });
    }
    if (!live.has(market_id)) {
      const message = 'Market not found';
      errors.push({ index, field: 'shops.market_id', message });
    }
    if (shop) chosen.add(shop);
    if (refusal || !shop || typeof shop === 'string') continue;

    const billedRows = shop.rowIds.filter((id) => billed.has(id));
    const names = billedRows.flatMap((id) => byId.get(id)?.raw_merchant ?? []);
    links.push(
      ...[...new Set(names)].map((name) => ({ marketId: market_id, name })),
    );
  }
  return { links: errors.length > 0 ? [] : links, errors };
}

/** The market the text of a purchase leads to now. */
function marketOf(
  { type, raw_merchant }: BankTransaction,
  shops: KnownShops,
): string | undefined {
  return type === BankTransactionType.EXPENSE
    ? shops.get(raw_merchant)?.market_id
    : undefined;
}

function refusalOf(entry: {
  row: BankTransaction | undefined;
  shop: UnknownShop | string | undefined;
  market: string | undefined;
  market_id: string;
  chosen: Set<UnknownShop | string>;
}): string | undefined {
  const { row, shop, market, market_id, chosen } = entry;
  if (!row) return 'Not a row of this import';
  if (!shop) return 'The row has no shop';
  if (chosen.has(shop)) return 'The shop has an entry already';
  return market !== undefined && market !== market_id
    ? 'The name leads to another shop already'
    : undefined;
}
