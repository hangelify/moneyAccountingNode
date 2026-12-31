import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { distinctiveWords } from '../../common/utils/merchant-name';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import {
  type NamedMarket,
  rankSimilar,
  type SimilarMarket,
} from './similar-markets';

const market = (
  market_id: string,
  name: string,
  over: Partial<NamedMarket> = {},
): NamedMarket => ({ market_id, name, names: [], category: null, ...over });

const similar = (wanted: string, markets: NamedMarket[]): SimilarMarket[] =>
  rankSimilar([wanted], markets).get(wanted) ?? [];

const score = (wanted: string, name: string): number | undefined =>
  similar(wanted, [market('m', name)])[0]?.score;

describe('rankSimilar', () => {
  it.each([
    ['LINELA', 'Linella', 0.8],
    ["ANDY'S PIZZA CENTRU", 'Andys Pizza', 0.63],
    ['ПЯТЕРОЧКА', 'Пятёрочка Центр', 0.77],
    ['MCDONALD', 'McDonalds', 0.84],
    // Exactly the threshold.
    ['BOMBA', 'Bomba Electronics', 0.5],
  ])('scores a likely name: %s, %s', (wanted, name, expected) => {
    expect(score(wanted, name)).toBe(expected);
  });

  it.each([
    ['FARMACIA FELICIA', 'FARMACIA FAMILIEI'],
    ['FARMACIA FAMILIEI', 'FARMACIA FELICIA'],
    ['NEA ODOS', 'Olympia Odos'],
    ['ZOO FAMI', 'Farmacia Familiei'],
    ['АПТЕКА ФЕЛИЦИЯ', 'Аптека Семейная'],
  ])('leaves out an unlikely one: %s, %s', (wanted, name) => {
    expect(score(wanted, name)).toBeUndefined();
  });

  it('does not match Cyrillic with Latin', () => {
    expect(score('ПЯТЕРОЧКА', 'Pyaterochka')).toBeUndefined();
  });

  it.each([
    ['KFS', 'KFC'],
    ['CAFE ABC', 'Abc Bar'],
    ['F128', 'F129'],
    ['MARKET 24', 'Market 24'],
    ['***', '***'],
  ])('needs four letters: %s, %s', (wanted, name) => {
    expect(score(wanted, name)).toBeUndefined();
  });

  it('puts the best first, three at most', () => {
    const found = similar(
      'LINELA',
      ['Linella', 'Linela Grup', 'Linela', 'Linelo'].map((name) =>
        market(name, name),
      ),
    );
    expect(found).toHaveLength(3);
    expect(found[0]).toMatchObject({ name: 'Linela', score: 1 });
    const scores = found.map((one) => one.score);
    expect(scores).toEqual(scores.toSorted((a, b) => b - a));
  });

  it('settles a tie by name, then id', () => {
    const found = similar('CONTINENTAL', [
      market('b', 'Continental'),
      market('a', 'Continental'),
      market('c', 'Bar Continental'),
    ]);
    expect(found.map((one) => [one.name, one.market_id, one.score])).toEqual([
      ['Bar Continental', 'c', 1],
      ['Continental', 'a', 1],
      ['Continental', 'b', 1],
    ]);
  });

  it("takes the best of a market's names", () => {
    const casa = market('m', 'Casa', { names: ['LINELLA 222', 'XYZW'] });
    expect(similar('LINELA', [casa])).toEqual([
      { market_id: 'm', name: 'Casa', score: 0.8, category: null },
    ]);
  });

  it('passes the category on', () => {
    const category = {
      category_id: 'c',
      sub_category_id: null,
      source: MarketCategorySource.USER,
    };
    const linella = market('m', 'Linella', { category });
    expect(similar('LINELA', [linella])[0]?.category).toEqual(category);
  });

  it('leaves out a name with none', () => {
    const found = rankSimilar(['LINELA', 'ZARA'], [market('m', 'Linella')]);
    expect([...found.keys()]).toEqual(['LINELA']);
  });
});

/** Every pair compared, without an index or a bound; one name a market. */
function compareAll(wanted: string[], names: string[]): Map<string, unknown> {
  const trigrams = (name: string): Set<string> => {
    const words = distinctiveWords(name);
    if (words.join('').replace(/\P{L}/gu, '').length < 4) return new Set();
    return new Set(
      words.flatMap((word) => {
        const text = `  ${word} `;
        return Array.from(text.slice(2), (_, i) => text.slice(i, i + 3));
      }),
    );
  };
  const markets = names.map((name) => ({ name, own: trigrams(name) }));
  return new Map(
    wanted.flatMap((name) => {
      const own = trigrams(name);
      const found = markets
        .map((one) => ({
          name: one.name,
          score:
            (2 * [...own].filter((trigram) => one.own.has(trigram)).length) /
            (own.size + one.own.size),
        }))
        .filter(({ score }) => score >= 0.5)
        .toSorted((a, b) => b.score - a.score || (a.name < b.name ? -1 : 1))
        .slice(0, 3)
        .map((one) => [one.name, Math.round(one.score * 100) / 100]);
      return found.length > 0 ? [[name, found] as const] : [];
    }),
  );
}

const marketsOf = (names: string[]): NamedMarket[] =>
  names.map((name) => market(name, name));

const briefly = (found: Map<string, SimilarMarket[]>): Map<string, unknown> =>
  new Map(
    [...found].map(([wanted, shops]) => [
      wanted,
      shops.map(({ name, score }) => [name, score]),
    ]),
  );

/** `length` different names of 1 to 3 words of syllables, the same each run. */
function ordinaryNames(length: number, seed: number): string[] {
  const syllables = 'ba ko lin ela mar tor sen vi cas dro pel ur ni sha'.split(
    ' ',
  );
  let state = seed;
  const next = (below: number): number => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
  const word = (): string =>
    Array.from({ length: 2 + next(3) }, () => syllables[next(14)]).join('');
  const names = new Set<string>();
  while (names.size < length) {
    names.add(Array.from({ length: 1 + next(3) }, word).join(' '));
  }
  return [...names];
}

describe('rankSimilar over many names', () => {
  it('compares 300 ordinary names with 3000 completely', () => {
    const wanted = ordinaryNames(300, 1);
    const names = ordinaryNames(3_000, 2);
    const found = rankSimilar(wanted, marketsOf(names));
    expect(found.size).toBeGreaterThan(100);
    expect(briefly(found)).toEqual(compareAll(wanted, names));
  });

  it('compares the texts of real statements completely', () => {
    const texts = ['2026-06-01_2026-11-30', '2026-12-01_2026-12-13'].map(
      (period) => {
        const { pages } = JSON.parse(
          readFileSync(
            join(
              __dirname,
              '../../../test/fixtures/bank-statements/maib',
              `${period}.json`,
            ),
            'utf8',
          ),
        ) as { pages: { items: { s: string; x: number }[] }[] };
        // The column of descriptions.
        return pages.flatMap(({ items }) =>
          items.filter(({ x }) => x === 150).map(({ s }) => s),
        );
      },
    );
    const names = [...new Set(texts.flat())];
    expect(names.length).toBeGreaterThan(150);
    expect(briefly(rankSimilar(names, marketsOf(names)))).toEqual(
      compareAll(names, names),
    );
  });

  /** Different names, alike but for their ends. */
  const alike = (length: number, start: string, end = ''): string[] =>
    Array.from({ length }, (_, i) => {
      const letters = i
        .toString()
        .padStart(4, '0')
        .replace(/\d/g, (digit) => String.fromCharCode(97 + Number(digit)));
      return `${start}${letters}${end}`;
    });
  const LONG = 'abcdefghijklmnopqrstuvwxyz'.repeat(9);

  it('stops comparing when a statement asks for too much', () => {
    const wanted = alike(1_000, 'abcdefghijklmnopqrstuv', 'x');
    const markets = marketsOf([
      ...alike(3_000, 'abcdefghijklmnopqrstuv', 'y'),
      'Linella',
    ]);

    const found = rankSimilar([...wanted, 'LINELA'], markets);

    expect(found.get(wanted[0] ?? '')).toHaveLength(3);
    expect(found.has(wanted.at(-1) ?? '')).toBe(false);
    // What costs little is compared still.
    expect(found.get('LINELA')).toMatchObject([{ score: 0.8 }]);
    expect(rankSimilar([...wanted, 'LINELA'], markets.toReversed())).toEqual(
      found,
    );
  });

  it('offers no shop beyond the names it reads', () => {
    const names = alike(3_000, LONG);
    const [first = '', last = ''] = [names[0], names.at(-1)];

    const found = rankSimilar([first, last], marketsOf(names));

    expect(found.get(first)?.[0]).toMatchObject({ name: first, score: 1 });
    expect(found.get(last)?.map(({ name }) => name)).not.toContain(last);
  });

  it('looks for no more shops than it reads', () => {
    const wanted = alike(3_000, LONG);
    const [first = '', last = ''] = [wanted[0], wanted.at(-1)];

    const found = rankSimilar(wanted, marketsOf([first, last]));

    expect(found.has(first)).toBe(true);
    expect(found.has(last)).toBe(false);
  });
});
