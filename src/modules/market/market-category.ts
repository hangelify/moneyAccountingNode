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
