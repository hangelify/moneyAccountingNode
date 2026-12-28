import type { EntityManager } from '@mikro-orm/core';
import { MarketNameSource } from '../../types/market-name-source.enum';
import { mergeMarketCategories } from './market-category';
import { execRows, lockMarketNames, toStoredName } from './market-names';
import {
  type MarketNamesPlan,
  type MarketRow,
  type NameRow,
  planMarketNames,
} from './market-names-plan';

/** Attempts of a household that Postgres picked as a deadlock victim. */
const ATTEMPTS = 3;

export interface HouseholdResult {
  household_id: string;
  household_name: string;
  plan: MarketNamesPlan;
  /** Why nothing of this household was written. */
  error?: string;
}

interface HouseholdRow {
  id: string;
  name: string;
}

/**
 * Gives the markets of every live household their names and merges the
 * duplicates (HAN-74); without `apply` only says what it would do. Each
 * household has its own transaction: an error in one leaves the others done.
 * A merge cannot be undone, so a key in `skip` that no market has is refused.
 */
export async function rebuildMarketNames(
  em: EntityManager,
  opts: { apply: boolean; skip: string[]; householdIds?: string[] },
): Promise<HouseholdResult[]> {
  const households = await execRows<HouseholdRow>(
    em,
    `select h.id, h.name from households h
     where  h.deleted_at is null
       and  exists (select 1 from markets m
                    where m.household_id = h.id and m.deleted_at is null)
       and  (?::jsonb is null or ?::jsonb @> to_jsonb(h.id))
     order  by h.id`,
    Array.from({ length: 2 }, () =>
      opts.householdIds ? JSON.stringify(opts.householdIds) : null,
    ),
  );
  const skip = opts.skip.map((key) => key.trim().toLowerCase());
  await assertKnownKeys(em, households, skip);
  const results: HouseholdResult[] = [];
  for (const { id, name } of households) {
    const result = { household_id: id, household_name: name };
    try {
      results.push({
        ...result,
        plan: await rebuildWithRetry(em, id, { apply: opts.apply, skip }),
      });
    } catch (err) {
      results.push({
        ...result,
        plan: { merges: [], renames: [], splits: [], names: [] },
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}

/** A key in `skip` that would protect nothing. */
export class UnknownKeyError extends Error {}

async function assertKnownKeys(
  em: EntityManager,
  households: HouseholdRow[],
  skip: string[],
): Promise<void> {
  if (skip.length === 0) return;
  const names = await execRows<{ name: string }>(
    em,
    `select m.name from markets m
     where  m.deleted_at is null and ?::jsonb @> to_jsonb(m.household_id)
     union
     select n.name from market_names n
     join   markets m on m.id = n.market_id and m.deleted_at is null
     where  ?::jsonb @> to_jsonb(n.household_id)`,
    Array.from({ length: 2 }, () =>
      JSON.stringify(households.map(({ id }) => id)),
    ),
  );
  const known = new Set(names.map(({ name }) => toStoredName(name).key));
  const unknown = skip.filter((key) => !known.has(key));
  if (unknown.length > 0) {
    throw new UnknownKeyError(`No market has the key: ${unknown.join(', ')}`);
  }
}

/**
 * A bill being confirmed holds its row and waits for the names, which this
 * holds while it waits for the bill: Postgres ends one of the two.
 */
async function rebuildWithRetry(
  em: EntityManager,
  householdId: string,
  opts: { apply: boolean; skip: string[] },
): Promise<MarketNamesPlan> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await em
        .fork()
        .transactional((tx) => rebuildHousehold(tx, householdId, opts));
    } catch (err) {
      const { code } = err as { code?: unknown };
      if (attempt >= ATTEMPTS || code !== '40P01') throw err;
    }
  }
}

async function rebuildHousehold(
  tx: EntityManager,
  householdId: string,
  opts: { apply: boolean; skip: string[] },
): Promise<MarketNamesPlan> {
  if (opts.apply) {
    await lockMarketNames(tx, householdId);
    // A bill being saved holds its market (holdLiveMarkets), or waits here
    // and finds it deleted.
    await execRows(
      tx,
      `select id from markets where household_id = ? and deleted_at is null
       order by id for update`,
      [householdId],
    );
  }
  const markets = await execRows<MarketRow>(
    tx,
    `select m.id, m.name,
            (extract(epoch from m.created_at) * 1000)::float8 as created_at,
            (select count(*)::int from bills b
             where b.market_id = m.id and b.deleted_at is null) as bills
     from   markets m
     where  m.household_id = ? and m.deleted_at is null`,
    [householdId],
  );
  const names = await execRows<NameRow>(
    tx,
    `select n.market_id, n.name, n.key
     from   market_names n
     join   markets m on m.id = n.market_id and m.deleted_at is null
     where  n.household_id = ?
     order  by n.created_at, n.name`,
    [householdId],
  );
  const plan = planMarketNames(markets, names, new Set(opts.skip));
  if (opts.apply) await write(tx, householdId, plan);
  return plan;
}

async function write(
  tx: EntityManager,
  householdId: string,
  plan: MarketNamesPlan,
): Promise<void> {
  // Left by the previous version, which deletes a market without its names.
  await execRows(
    tx,
    `delete from market_names n using markets m
     where  m.id = n.market_id and m.deleted_at is not null
       and  n.household_id = ?`,
    [householdId],
  );
  const losers = plan.merges.flatMap(({ keeper, losers: gone }) =>
    gone.map(({ id, name }) => ({ id, name, keeper: keeper.id })),
  );
  await execRows(
    tx,
    `update bills b
     set    market_id = v.keeper, updated_at = now(),
            market_name_raw = coalesce(nullif(b.market_name_raw, ''), v.name)
     from   jsonb_to_recordset(?::jsonb) as v(id uuid, name text, keeper uuid)
     where  b.market_id = v.id`,
    [JSON.stringify(losers)],
  );
  await mergeMarketCategories(tx, losers);
  await execRows(
    tx,
    `update markets m set deleted_at = now(), updated_at = now()
     from   jsonb_to_recordset(?::jsonb) as v(id uuid)
     where  m.id = v.id`,
    [JSON.stringify(losers)],
  );
  await execRows(
    tx,
    `insert into market_names (household_id, market_id, name, key, source)
     select ?, v.market_id, v.name, v.key, ?::market_name_source
     from   jsonb_to_recordset(?::jsonb) as v(market_id uuid, name text, key text)
     on conflict (household_id, lower(name)) do update
       set  market_id = excluded.market_id, key = excluded.key`,
    [householdId, MarketNameSource.BACKFILL, JSON.stringify(plan.names)],
  );
  const renames = JSON.stringify(plan.renames);
  await execRows(
    tx,
    `update bills b set market_name_raw = v."from", updated_at = now()
     from   jsonb_to_recordset(?::jsonb) as v(id uuid, "from" text)
     where  b.market_id = v.id and coalesce(b.market_name_raw, '') = ''`,
    [renames],
  );
  await execRows(
    tx,
    `update markets m set name = v."to", updated_at = now()
     from   jsonb_to_recordset(?::jsonb) as v(id uuid, "to" text)
     where  m.id = v.id`,
    [renames],
  );
}
