import { toStoredName } from './market-names';

/** A live market; `bills` counts those not deleted. */
export interface MarketRow {
  id: string;
  name: string;
  /** Milliseconds since the epoch. */
  created_at: number;
  bills: number;
}

export interface NameRow {
  market_id: string;
  name: string;
  key: string | null;
}

export interface MarketNamesPlan {
  merges: { keys: string[]; keeper: MarketRow; losers: MarketRow[] }[];
  /** `key` is what `skip` takes to prevent it. */
  renames: { id: string; from: string; to: string; key: string }[];
  /** One market whose names now have several keys: reported, never changed. */
  splits: { id: string; name: string; keys: string[] }[];
  /** Every name row after the run that is new or differs. */
  names: NameRow[];
}

const fold = (name: string): string => name.toLowerCase();
const isCalledLikeItsGroup = (market: MarketRow): boolean =>
  fold(toStoredName(market.name).display) === fold(market.name);

/** The market a merge keeps comes first. */
function keeperOrder(a: MarketRow, b: MarketRow): number {
  return (
    Number(isCalledLikeItsGroup(b)) - Number(isCalledLikeItsGroup(a)) ||
    b.bills - a.bills ||
    a.created_at - b.created_at ||
    (a.id < b.id ? -1 : 1)
  );
}

/** Adds `value` to the set under `key`. */
function addTo<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
}

/** The markets being planned, in keeper order, and what is known of them. */
interface Groups {
  markets: MarketRow[];
  /** Each market's own and recorded names, in the order of the markets. */
  claims: NameRow[];
  /** The markets that claim each key that is not skipped. */
  marketsOfKey: Map<string, Set<string>>;
  /** The keeper of a market, itself when nothing merges it. */
  keeperOf: (marketId: string) => string;
  /** The markets that stay. */
  kept: MarketRow[];
}

/** Groups the markets that share a key, directly or through a chain. */
function groupMarkets(
  rows: MarketRow[],
  names: NameRow[],
  skip: ReadonlySet<string>,
): Groups {
  const markets = [...rows].sort(keeperOrder);
  const recorded = new Map<string, Set<string>>();
  for (const { market_id, name } of names) addTo(recorded, market_id, name);
  const claims = markets.flatMap(({ id, name: own }) =>
    [own, ...(recorded.get(id) ?? [])].map((name) => ({
      market_id: id,
      name,
      key: toStoredName(name).key,
    })),
  );

  const marketsOfKey = new Map<string, Set<string>>();
  const keysOfMarket = new Map<string, Set<string>>();
  for (const { market_id, key } of claims) {
    if (key === null || skip.has(key)) continue;
    addTo(marketsOfKey, key, market_id);
    addTo(keysOfMarket, market_id, key);
  }

  const keepers = new Map<string, string>();
  for (const { id: keeper } of markets) {
    if (keepers.has(keeper)) continue;
    const queue = [keeper]; // grows while it is walked
    for (const id of queue) {
      if (keepers.has(id)) continue;
      keepers.set(id, keeper);
      for (const key of keysOfMarket.get(id) ?? []) {
        queue.push(...(marketsOfKey.get(key) ?? []));
      }
    }
  }
  const keeperOf = (id: string): string => keepers.get(id) ?? id;
  const kept = markets.filter((m) => keeperOf(m.id) === m.id);
  return { markets, claims, marketsOfKey, keeperOf, kept };
}

function listMerges(groups: Groups): MarketNamesPlan['merges'] {
  const { markets, marketsOfKey, keeperOf, kept } = groups;
  return kept.flatMap((keeper) => {
    const losers = markets.filter(
      (m) => m.id !== keeper.id && keeperOf(m.id) === keeper.id,
    );
    if (losers.length === 0) return [];
    const keys = [...marketsOfKey]
      .filter(
        ([, ids]) =>
          ids.size > 1 && [...ids].some((id) => keeperOf(id) === keeper.id),
      )
      .map(([key]) => key);
    return [{ keys, keeper, losers }];
  });
}

/** The market each key leads to; a skipped key stays where it is. */
function findOwners(
  { claims, keeperOf }: Groups,
  names: NameRow[],
  skip: ReadonlySet<string>,
): Map<string, string> {
  const owners = new Map<string, string>();
  const held = names.filter(({ key }) => key !== null && skip.has(key));
  for (const { market_id, key } of [...held, ...claims]) {
    if (key !== null && !owners.has(key)) owners.set(key, keeperOf(market_id));
  }
  return owners;
}

function listRenames(
  { claims, keeperOf, kept }: Groups,
  owners: Map<string, string>,
  skip: ReadonlySet<string>,
): MarketNamesPlan['renames'] {
  const skipped = new Set(
    claims
      .filter(({ key }) => key !== null && skip.has(key))
      .map(({ market_id }) => keeperOf(market_id)),
  );
  const taken = new Set(kept.map((m) => fold(m.name)));
  return kept.flatMap(({ id, name: from }) => {
    const { display: to, key } = toStoredName(from);
    if (key === null || skipped.has(id) || taken.has(fold(to))) return [];
    if (!leadsTo(owners, toStoredName(to).key, id)) return [];
    taken.add(fold(to));
    return [{ id, from, to, key }];
  });
}

/** Whether the key is this market's, or nobody's. */
function leadsTo(
  owners: Map<string, string>,
  key: string | null,
  marketId: string,
): boolean {
  const owner = key === null ? undefined : owners.get(key);
  return owner === undefined || owner === marketId;
}

/**
 * Every name row after the run, one per name. A market's own name is its own
 * even when it was recorded for another one, as in the lookup.
 */
function finalNames(
  { markets, keeperOf }: Groups,
  names: NameRow[],
  renames: MarketNamesPlan['renames'],
  owners: Map<string, string>,
): NameRow[] {
  const rows = new Map(
    [
      ...names,
      ...markets.map((m) => ({ market_id: m.id, name: m.name })),
      ...renames.map((r) => ({ market_id: r.id, name: r.to })),
    ].map(({ market_id, name }) => [fold(name), keeperOf(market_id)]),
  );
  const spelling = new Map(
    [
      ...renames.map((r) => r.to),
      ...markets.map((m) => m.name),
      ...names.map((n) => n.name),
    ].map((name) => [fold(name), name]),
  );
  return [...rows].map(([folded, market_id]) => {
    const name = spelling.get(folded) ?? folded;
    const { key } = toStoredName(name);
    return {
      market_id,
      name,
      key: leadsTo(owners, key, market_id) ? key : null,
    };
  });
}

function listSplits(
  { kept }: Groups,
  names: NameRow[],
): MarketNamesPlan['splits'] {
  const keysOf = new Map<string, Set<string>>();
  for (const { market_id, key } of names) {
    if (key !== null) addTo(keysOf, market_id, key);
  }
  return kept.flatMap(({ id, name }) => {
    const keys = [...(keysOf.get(id) ?? [])];
    return keys.length > 1 ? [{ id, name, keys }] : [];
  });
}

/**
 * What `markets:names` does to one household (HAN-74): gives every market its
 * names with keys computed anew, merges the markets that share a key, and
 * calls what is left after its group. A key in `skip` merges and renames
 * nothing. Pure: reads and writes nothing.
 */
export function planMarketNames(
  markets: MarketRow[],
  names: NameRow[],
  skip: ReadonlySet<string>,
): MarketNamesPlan {
  const groups = groupMarkets(markets, names, skip);
  const owners = findOwners(groups, names, skip);
  const renames = listRenames(groups, owners, skip);
  const after = finalNames(groups, names, renames, owners);
  const before = new Map(names.map((n) => [fold(n.name), n]));
  return {
    merges: listMerges(groups),
    renames,
    splits: listSplits(groups, after),
    names: after.filter((row) => {
      const old = before.get(fold(row.name));
      return old?.market_id !== row.market_id || old.key !== row.key;
    }),
  };
}
