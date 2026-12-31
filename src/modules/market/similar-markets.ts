import { distinctiveWords } from '../../common/utils/merchant-name';
import type { MarketCategory } from './market-names';

/** Below it a likeness is chance: "Nea Odos" and "Olympia Odos" have 0.48. */
const MIN_SCORE = 0.5;
const MAX_SIMILAR = 3;
/** Shorter names differ by one letter and still reach the score: KFC, KFS. */
const MIN_LETTERS = 4;
/** Characters of the names on each side, as given and cleaned: some 6 000 usual names. */
const MAX_READ = 200_000;
/** Common trigrams counted in one ranking: 300 usual names and 3 000 have a third of it. */
const MAX_COMMON = 4_000_000;

export interface NamedMarket {
  market_id: string;
  /** The market's own name. */
  name: string;
  /** The names recorded for it. */
  names: string[];
  category: MarketCategory | null;
}

export interface SimilarMarket {
  market_id: string;
  name: string;
  /** 0.5 to 1, rounded to hundredths. */
  score: number;
  category: MarketCategory | null;
}

/** A name of a market, with the number of its trigrams. */
interface IndexedName {
  market: NamedMarket;
  size: number;
}

interface NameIndex {
  names: IndexedName[];
  /** The places in `names` of those that have a trigram. */
  byTrigram: Map<string, number[]>;
  /** Room to count the common trigrams of each name; zeros between uses. */
  common: Uint32Array;
}

type Scored = [market: NamedMarket, score: number];

/**
 * Up to 3 markets for each of `wanted`, best first; a name with none is
 * absent. The score is the Dice coefficient of the trigrams of the names'
 * distinctive words. An index keeps it quick, as few names share a trigram.
 *
 * It runs while other requests wait, and the names may come from a crafted
 * file, so the work is bounded: names past MAX_READ are left out, in the
 * order given, and so is a wanted one that would exceed MAX_COMMON.
 */
export function rankSimilar(
  wanted: string[],
  markets: NamedMarket[],
): Map<string, SimilarMarket[]> {
  const index = indexNames(markets);
  const found = new Map<string, SimilarMarket[]>();
  let left = MAX_COMMON;
  for (const [name, trigrams] of readNames(new Set(wanted), (one) => one)) {
    const places = [...trigrams].map(
      (trigram) => index.byTrigram.get(trigram) ?? [],
    );
    const cost = places.reduce((sum, { length }) => sum + length, 0);
    if (cost > left) continue;
    left -= cost;
    const best = bestOf(index, places, trigrams.size);
    if (best.length > 0) found.set(name, best.map(toSimilar));
  }
  return found;
}

/** Each item with the trigrams of its name, until MAX_READ is spent. */
function* readNames<T>(
  items: Iterable<T>,
  nameOf: (item: T) => string,
): Generator<[T, Set<string>]> {
  let left = MAX_READ;
  for (const item of items) {
    const name = nameOf(item);
    const words = distinctiveWords(name);
    left -= name.length + words.join('').length;
    if (left < 0) return;
    yield [item, trigramsOf(words)];
  }
}

/** Every name of the markets, their own ones too, by each of its trigrams. */
function indexNames(markets: NamedMarket[]): NameIndex {
  const all = markets.flatMap((market) =>
    [...new Set([market.name, ...market.names])].map((name) => ({
      market,
      name,
    })),
  );
  const names: IndexedName[] = [];
  const byTrigram = new Map<string, number[]>();
  for (const [{ market }, trigrams] of readNames(all, ({ name }) => name)) {
    const place = names.push({ market, size: trigrams.size }) - 1;
    for (const trigram of trigrams) {
      const places = byTrigram.get(trigram);
      if (places) places.push(place);
      else byTrigram.set(trigram, [place]);
    }
  }
  return { names, byTrigram, common: new Uint32Array(names.length) };
}

/** The best markets for a name of `size` trigrams, found at `places`. */
function bestOf(
  { names, common }: NameIndex,
  places: number[][],
  size: number,
): Scored[] {
  const met: number[] = [];
  for (const sharing of places) {
    for (const place of sharing) {
      const count = common[place] ?? 0;
      if (count === 0) met.push(place);
      common[place] = count + 1;
    }
  }
  const best: Scored[] = [];
  for (const place of met) {
    const name = names[place];
    const count = common[place] ?? 0;
    common[place] = 0;
    if (!name) continue;
    const score = (2 * count) / (size + name.size);
    if (score >= MIN_SCORE) takeIn(best, [name.market, score]);
  }
  return best;
}

/** Puts another name's score into the list, which is best first and short. */
function takeIn(best: Scored[], one: Scored): void {
  const last = best[MAX_SIMILAR - 1];
  // Most names of a crowd end here.
  if (last && byRank(last, one) <= 0) return;
  const same = best.findIndex(([market]) => market === one[0]);
  if (same >= 0) {
    if ((best[same]?.[1] ?? 0) >= one[1]) return;
    best.splice(same, 1);
  }
  const place = best.findIndex((other) => byRank(one, other) < 0);
  best.splice(place < 0 ? best.length : place, 0, one);
  if (best.length > MAX_SIMILAR) best.pop();
}

/** The best score first, then by name and id. */
function byRank([a, x]: Scored, [b, y]: Scored): number {
  return y - x || compare(a.name, b.name) || compare(a.market_id, b.market_id);
}

function toSimilar([market, score]: Scored): SimilarMarket {
  return {
    market_id: market.market_id,
    name: market.name,
    score: Math.round(score * 100) / 100,
    category: market.category,
  };
}

function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** None for the words of a name too short to compare. */
function trigramsOf(words: string[]): Set<string> {
  const letters = words.join('').match(/\p{L}/gu)?.length ?? 0;
  if (letters < MIN_LETTERS) return new Set();
  return new Set(
    words.flatMap((word) => {
      const padded = `  ${word} `;
      return Array.from({ length: padded.length - 2 }, (_, i) =>
        padded.slice(i, i + 3),
      );
    }),
  );
}
