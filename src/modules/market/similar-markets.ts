import { distinctiveWords } from '../../common/utils/merchant-name';
import type { MarketCategory } from './market-names';

/** Below it a likeness is chance: "Nea Odos" and "Olympia Odos" have 0.48. */
const MIN_SCORE = 0.5;
const MAX_SIMILAR = 3;
/** Shorter names differ by one letter and still reach the score: KFC, KFS. */
const MIN_LETTERS = 4;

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

/**
 * Up to 3 markets for each of `wanted`, best first; a name with none is
 * absent. The score is the Dice coefficient of the trigrams of the names'
 * distinctive words. An index keeps it quick for a long statement in a
 * household of many shops, as few names share a trigram.
 */
export function rankSimilar(
  wanted: string[],
  markets: NamedMarket[],
): Map<string, SimilarMarket[]> {
  const byTrigram = indexNames(markets);
  return new Map(
    [...new Set(wanted)].flatMap((name) => {
      const found = bestOf(scoresOf(trigramsOf(name), byTrigram));
      return found.length > 0 ? [[name, found] as const] : [];
    }),
  );
}

/** Every name of the markets, their own ones too, by each of its trigrams. */
function indexNames(markets: NamedMarket[]): Map<string, IndexedName[]> {
  const names = markets.flatMap((market) =>
    [...new Set([market.name, ...market.names])].map((name) => ({
      market,
      trigrams: trigramsOf(name),
    })),
  );
  const byTrigram = new Map<string, IndexedName[]>();
  for (const { market, trigrams } of names) {
    const indexed = { market, size: trigrams.size };
    for (const trigram of trigrams) {
      const sharing = byTrigram.get(trigram);
      if (sharing) sharing.push(indexed);
      else byTrigram.set(trigram, [indexed]);
    }
  }
  return byTrigram;
}

/** The best score of each market that shares a trigram. */
function scoresOf(
  trigrams: Set<string>,
  byTrigram: Map<string, IndexedName[]>,
): Map<NamedMarket, number> {
  const common = new Map<IndexedName, number>();
  for (const trigram of trigrams) {
    for (const name of byTrigram.get(trigram) ?? []) {
      common.set(name, (common.get(name) ?? 0) + 1);
    }
  }
  const scores = new Map<NamedMarket, number>();
  for (const [{ market, size }, count] of common) {
    const score = (2 * count) / (trigrams.size + size);
    scores.set(market, Math.max(score, scores.get(market) ?? 0));
  }
  return scores;
}

function bestOf(scores: Map<NamedMarket, number>): SimilarMarket[] {
  return [...scores]
    .filter(([, score]) => score >= MIN_SCORE)
    .toSorted(
      ([a, x], [b, y]) =>
        y - x || compare(a.name, b.name) || compare(a.market_id, b.market_id),
    )
    .slice(0, MAX_SIMILAR)
    .map(([{ market_id, name, category }, score]) => ({
      market_id,
      name,
      score: Math.round(score * 100) / 100,
      category,
    }));
}

function compare(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** None for a name too short to compare. */
function trigramsOf(name: string): Set<string> {
  const words = distinctiveWords(name);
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
