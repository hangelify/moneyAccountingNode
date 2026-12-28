import type { EntityManager } from '@mikro-orm/core';
import { normalizeMerchant } from '../../common/utils/merchant-name';
import type { MarketCategorySource } from '../../types/market-category-source.enum';
import type { MarketNameSource } from '../../types/market-name-source.enum';

const MAX_LENGTH = 255;

const cut = (text: string): string =>
  Array.from(text).slice(0, MAX_LENGTH).join('');

/** A name as it is stored; `key` is null for a blank one. */
export interface StoredName {
  name: string;
  key: string | null;
  /** The name of a market created from it. */
  display: string;
}

export function toStoredName(raw: string): StoredName {
  const name = cut(raw);
  const merchant = normalizeMerchant(name);
  return {
    name,
    key: merchant && cut(merchant.key),
    display: merchant ? cut(merchant.display) : name,
  };
}

export async function execRows<T>(
  em: EntityManager,
  query: string,
  params: unknown[],
): Promise<T[]> {
  return (await em
    .getConnection()
    .execute(query, params, 'all', em.getTransactionContext())) as T[];
}

/**
 * Serialises, for one household, the writes of its market names, so that a
 * key never leads to two live markets. Released when `tx`'s transaction ends.
 */
export async function lockMarketNames(
  tx: EntityManager,
  householdId: string,
): Promise<void> {
  await execRows(
    tx,
    `select pg_advisory_xact_lock(hashtext('household-market-names:' || ?))`,
    [householdId],
  );
}

/**
 * Which of these markets are live, held so until `tx` ends: a merge
 * (`markets:names`) waits for the bills being saved. One under way is waited
 * for, and the markets it deleted are left out.
 */
export async function holdLiveMarkets(
  tx: EntityManager,
  householdId: string,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await execRows<{ id: string }>(
    tx,
    `select id from markets
     where  household_id = ? and deleted_at is null
       and  id in (select v::uuid from jsonb_array_elements_text(?::jsonb) v)
     order  by id
     for    key share of markets`,
    [householdId, JSON.stringify(ids)],
  );
  return new Set(rows.map(({ id }) => id));
}

/** The category a market remembers, while it acts (see market-category.ts). */
export interface MarketCategory {
  category_id: string;
  sub_category_id: string | null;
  source: MarketCategorySource;
}

export interface FoundMarket {
  market_id: string;
  /** The market's own name. */
  name: string;
  category: MarketCategory | null;
  /** Whether the name itself is one of a live market's names. */
  recorded: boolean;
}

/**
 * `lookupMarkets`: the household twice, then the names as jsonb (knex would
 * expand an array into one placeholder per value).
 */
const LOOKUP = `with live_names as (
   select n.name, n.key, n.market_id, n.created_at
   from   market_names n
   join   markets m on m.id = n.market_id and m.deleted_at is null
   where  n.household_id = ?
 ),
 live_markets as (
   select id, name from markets
   where  household_id = ? and deleted_at is null
 ),
 found as (
   select w.position,
          coalesce(
            (select id from live_markets where lower(name) = lower(w.name)),
            r.market_id,
            (select market_id from live_names where key = w.key
             order by created_at limit 1),
            (select id from live_markets where lower(name) = lower(w.display))
          ) as market_id,
          r.market_id is not null as recorded
   from   jsonb_to_recordset(?::jsonb)
            as w(position int, name text, key text, display text)
   left   join live_names r on lower(r.name) = lower(w.name)
 )
 select f.position, f.market_id, m.name, f.recorded,
        case when c.id is not null then json_build_object(
          'category_id', c.id,
          'sub_category_id', sc.id,
          'source', m.category_source
        ) end as category
 from   found f
 join   markets m on m.id = f.market_id
 left   join categories c on c.id = m.category_id and c.deleted_at is null
 left   join sub_categories sc on sc.id = m.sub_category_id
          and sc.category_id = c.id and sc.deleted_at is null`;

/**
 * The household's live market of each name, by the name as passed; unknown
 * and blank names are absent. In this order: the market's own name, a
 * recorded name, the key, and the name a new market would get, for a market
 * whose names are not recorded yet. With the category the market remembers.
 * One query, which writes nothing.
 */
export async function lookupMarkets(
  em: EntityManager,
  householdId: string,
  names: string[],
): Promise<Map<string, FoundMarket>> {
  const wanted = names.filter((name) => name.trim() !== '');
  if (wanted.length === 0) return new Map();
  const rows = await execRows<{
    position: number;
    market_id: string;
    name: string;
    recorded: boolean;
    category: MarketCategory | null;
  }>(em, LOOKUP, [
    householdId,
    householdId,
    JSON.stringify(
      wanted.map((name, position) => ({ position, ...toStoredName(name) })),
    ),
  ]);
  return new Map(
    rows.flatMap(({ position, ...found }) => {
      const name = wanted[position];
      return name === undefined ? [] : [[name, found] as const];
    }),
  );
}

/**
 * Records a name of a live market; needs `lockMarketNames`. A name that is
 * recorded stays as it is, unless its market is deleted. The key is left out
 * when another live market has it.
 */
export async function recordName(
  tx: EntityManager,
  args: {
    householdId: string;
    marketId: string;
    name: string;
    source: MarketNameSource;
  },
): Promise<void> {
  const { name, key } = toStoredName(args.name);
  await execRows(
    tx,
    `insert into market_names (household_id, market_id, name, key, source)
     select v.household_id, v.market_id, v.name,
            case when exists (
              select 1 from market_names n
              join   markets m on m.id = n.market_id and m.deleted_at is null
              where  n.household_id = v.household_id and n.key = v.key
                and  n.market_id <> v.market_id
            ) then null else v.key end,
            v.source
     from   (values (?::uuid, ?::uuid, ?::text, ?::text, ?::market_name_source))
              as v(household_id, market_id, name, key, source)
     on conflict (household_id, lower(name)) do update
       set   market_id = excluded.market_id, name = excluded.name,
             key = excluded.key, source = excluded.source, created_at = now()
       where exists (
         select 1 from markets m
         where  m.id = market_names.market_id and m.deleted_at is not null
       )`,
    [args.householdId, args.marketId, name, key, args.source],
  );
}
