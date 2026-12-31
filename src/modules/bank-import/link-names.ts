import type { KnownShops } from './bank-import-preview';
import type { PlannedLink } from './confirm-plan';
import type { NameLinks } from './shop-choices';
import { shopKey } from './unknown-shops';

/**
 * Which of the bank's names the shops of explicitly linked bills are to
 * remember (HAN-288). `record` holds the names that lead nowhere yet, `move`
 * those of another market. Of two links of one shop the later operation
 * counts, on one day the lower row; `links` are in the order of the statement.
 */
export function planLinkNames(args: {
  links: PlannedLink[];
  /** What the texts of the links lead to now. */
  shops: KnownShops;
  /** Keys of the shops that have an entry in `shops` of the request. */
  chosen: Set<string>;
  /** Which markets of the bills are live. */
  live: Set<string>;
}): { record: NameLinks; move: NameLinks } {
  const latest = new Map<
    string,
    { day: string; marketId: string; name: string }
  >();
  for (const { row, bill, index } of args.links) {
    const shop = shopKey(row);
    const marketId = bill.market_id;
    if (index === null || shop === undefined || marketId === null) continue;
    if (args.chosen.has(shop) || !args.live.has(marketId)) continue;
    const { operation_date: day, raw_merchant: name } = row;
    const other = latest.get(shop);
    if (!other || day >= other.day) latest.set(shop, { day, marketId, name });
  }

  const record: NameLinks = [];
  const move: NameLinks = [];
  for (const { marketId, name } of latest.values()) {
    const known = args.shops.get(name)?.market_id;
    if (known === marketId) continue;
    (known === undefined ? record : move).push({ marketId, name });
  }
  return { record, move };
}
