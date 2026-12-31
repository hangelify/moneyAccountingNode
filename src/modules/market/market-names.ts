import type { EntityManager } from '@mikro-orm/core';
import { normalizeMerchant } from '../../common/utils/merchant-name';
import type { MarketCategorySource } from '../../types/market-category-source.enum';
import type { MarketNameSource } from '../../types/market-name-source.enum';
import type { NamedMarket } from './similar-markets';

const MAX_LENGTH = 255;

/** Half of a surrogate pair, which PostgreSQL takes in no JSON, is replaced. */
const cut = (text: string): string =>
  Array.from(text.replace(/\p{Cs}/gu, '\u{FFFD}'))
    .slice(0, MAX_LENGTH)
    .join('');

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

/** The category of the live market `m`; needs the joins below. */
const CATEGORY = `case when c.id is not null then json_build_object(
          'category_id', c.id,
          'sub_category_id', sc.id,
          'source', m.category_source
        ) end as category`;
const CATEGORY_JOINS = `
 left   join categories c on c.id = m.category_id and c.deleted_at is null
 left   join sub_categories sc on sc.id = m.sub_category_id
          and sc.category_id = c.id and sc.deleted_at is null`;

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
        ${CATEGORY}
 from   found f
 join   markets m on m.id = f.market_id${CATEGORY_JOINS}`;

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

/** Every live market with its names and the category it remembers, the oldest first. One query. */
export async function listNamedMarkets(
  em: EntityManager,
  householdId: string,
): Promise<NamedMarket[]> {
  return execRows(
    em,
    `select m.id as market_id, m.name,
            coalesce(
              (select json_agg(n.name order by n.created_at, n.name)
               from   market_names n
               where  n.market_id = m.id),
              '[]'
            ) as names,
            ${CATEGORY}
     from   markets m${CATEGORY_JOINS}
     where  m.household_id = ? and m.deleted_at is null
     order  by m.created_at, m.id`,
    [householdId],
  );
}

/**
 * The category each live market remembers, by the market's id; absent without
 * one that acts. One query.
 */
export async function marketCategories(
  em: EntityManager,
  householdId: string,
): Promise<Map<string, MarketCategory>> {
  const rows = await execRows<{ market_id: string; category: MarketCategory }>(
    em,
    `select m.id as market_id,
            ${CATEGORY}
     from   markets m${CATEGORY_JOINS}
     where  m.household_id = ? and m.deleted_at is null and c.id is not null`,
    [householdId],
  );
  return new Map(rows.map(({ market_id, category }) => [market_id, category]));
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
  const { householdId, marketId, name, source } = args;
  await recordNames(tx, { householdId, links: [{ marketId, name }], source });
}

/** A name to record for a market. */
export interface NameLink {
  marketId: string;
  name: string;
}

/**
 * `recordName` for many, in one statement. Names of one key must go to one
 * market: the statement does not see the keys it writes itself.
 */
export async function recordNames(
  tx: EntityManager,
  args: { householdId: string; links: NameLink[]; source: MarketNameSource },
): Promise<void> {
  if (args.links.length === 0) return;
  const names = args.links.map(({ marketId, name: raw }, position) => {
    const { name, key } = toStoredName(raw);
    return { position, market_id: marketId, name, key };
  });
  await execRows(
    tx,
    // One statement cannot update a row twice: of two spellings the first stays.
    `insert into market_names (household_id, market_id, name, key, source)
     select distinct on (lower(v.name)) h.id, v.market_id, v.name,
            case when exists (
              select 1 from market_names n
              join   markets m on m.id = n.market_id and m.deleted_at is null
              where  n.household_id = h.id and n.key = v.key
                and  n.market_id <> v.market_id
            ) then null else v.key end,
            ?::market_name_source
     from   jsonb_to_recordset(?::jsonb)
              as v(position int, market_id uuid, name text, key text)
     cross  join (select ?::uuid as id) h
     order  by lower(v.name), v.position
     on conflict (household_id, lower(name)) do update
       set   market_id = excluded.market_id, name = excluded.name,
             key = excluded.key, source = excluded.source, created_at = now()
       where exists (
         select 1 from markets m
         where  m.id = market_names.market_id and m.deleted_at is not null
       )`,
    [args.source, JSON.stringify(names), args.householdId],
  );
}

/**
 * Gives these markets the recorded names of the same text or key, whichever
 * market has them; needs `lockMarketNames`. A name nobody recorded is left to
 * `recordNames`. Names of one key must go to one market.
 */
export async function moveRecordedNames(
  tx: EntityManager,
  householdId: string,
  links: NameLink[],
): Promise<void> {
  if (links.length === 0) return;
  await execRows(
    tx,
    `update market_names n
     set    market_id = v.market_id, key = v.key
     from   jsonb_to_recordset(?::jsonb)
              as v(market_id uuid, name text, key text)
     where  n.household_id = ?
       and  (n.key = v.key or lower(n.name) = lower(v.name))`,
    [
      JSON.stringify(
        links.map(({ marketId, name }) => ({
          market_id: marketId,
          ...toStoredName(name),
        })),
      ),
      householdId,
    ],
  );
}
