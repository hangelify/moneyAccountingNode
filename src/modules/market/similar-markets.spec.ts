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
