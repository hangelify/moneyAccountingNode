import type { EntityManager } from '@mikro-orm/core';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import { execRows, type MarketCategory } from './market-names';

/**
 * The category a market remembers for its future bank expenses (HAN-73). It
 * acts while its category is live: a deleted one stays in the columns, but
 * nothing reads it and anyone may replace it. `lookupMarkets` reads it.
 */
export interface MarketCategoryWrite extends MarketCategory {
  householdId: string;
  marketId: string;
}

/**
 * Remembers a live category for a live market of the same household; false
 * when nothing was written. The AI does not replace a user's choice that
 * acts. A sub-category that is deleted or of another category is left out.
 * One UPDATE, so a choice the user makes meanwhile is waited for and kept.
 */
export async function writeMarketCategory(
  em: EntityManager,
  write: MarketCategoryWrite,
): Promise<boolean> {
  const rows = await execRows<{ id: string }>(
    em,
    `update markets m
     set    category_id = c.id,
            sub_category_id = (
              select sc.id from sub_categories sc
              where  sc.id = ?::uuid and sc.category_id = c.id
                and  sc.deleted_at is null
            ),
            category_source = ?::market_category_source,
            category_set_at = now()
     from   categories c
     where  m.id = ? and m.household_id = ? and m.deleted_at is null
       and  c.id = ? and c.household_id = m.household_id
       and  c.deleted_at is null
       and  (? or m.category_id is null or m.category_source = 'ai'
             or not exists (
               select 1 from categories old
               where  old.id = m.category_id and old.deleted_at is null
             ))
     returning m.id`,
    [
      write.sub_category_id,
      write.source,
      write.marketId,
      write.householdId,
      write.category_id,
      write.source === MarketCategorySource.USER,
    ],
  );
  return rows.length > 0;
}

/**
 * Before `losers` are merged away: each keeper gets the best rule among its
 * own and theirs. One whose category is live wins, then the user's, then the
 * newest.
 */
export async function mergeMarketCategories(
  tx: EntityManager,
  losers: { id: string; keeper: string }[],
): Promise<void> {
  await execRows(
    tx,
    `with merged as (
       select id, keeper
       from   jsonb_to_recordset(?::jsonb) as v(id uuid, keeper uuid)
     ),
     best as (
       select distinct on (g.keeper) g.keeper, m.category_id,
              m.sub_category_id, m.category_source, m.category_set_at
       from   (select id, keeper from merged
               union select keeper, keeper from merged) g
       join   markets m on m.id = g.id
       join   categories c on c.id = m.category_id
       order  by g.keeper, c.deleted_at is null desc,
                 m.category_source = 'user' desc, m.category_set_at desc, m.id
     )
     update markets m
     set    category_id = best.category_id,
            sub_category_id = best.sub_category_id,
            category_source = best.category_source,
            category_set_at = best.category_set_at
     from   best
     where  m.id = best.keeper`,
    [JSON.stringify(losers)],
  );
}
