import {
  type MarketRow,
  type NameRow,
  planMarketNames,
} from './market-names-plan';

const market = (id: string, name: string, bills = 0, day = 1): MarketRow => ({
  id,
  name,
  bills,
  created_at: day,
});
const row = (
  market_id: string,
  name: string,
  key: string | null = null,
): NameRow => ({ market_id, name, key });
const plan = (
  markets: MarketRow[],
  names: NameRow[] = [],
  skip: string[] = [],
): ReturnType<typeof planMarketNames> =>
  planMarketNames(markets, names, new Set(skip));

const byName = (rows: NameRow[]): NameRow[] =>
  [...rows].sort((a, b) => b.name.localeCompare(a.name));

describe('planMarketNames', () => {
  it('keeps the market called like the group', () => {
    const result = plan([
      market('a', 'Linella', 1, 2),
      market('b', 'Linella 222', 5, 1),
    ]);

    expect(result.merges).toEqual([
      {
        keys: ['linella'],
        keeper: expect.objectContaining({ id: 'a' }) as MarketRow,
        losers: [expect.objectContaining({ id: 'b' })],
      },
    ]);
    expect(result.renames).toEqual([]);
    expect(byName(result.names)).toEqual([
      row('a', 'Linella 222', 'linella'),
      row('a', 'Linella', 'linella'),
    ]);
  });

  it('else keeps the one with more bills and names it after the group', () => {
    const result = plan([
      market('a', 'Linella 222', 1),
      market('b', 'Linella 35', 5),
    ]);

    expect(result.merges[0]?.keeper.id).toBe('b');
    expect(result.renames).toEqual([
      { id: 'b', from: 'Linella 35', to: 'Linella', key: 'linella' },
    ]);
    expect(result.names).toContainEqual(row('b', 'Linella', 'linella'));
  });

  it('else keeps the older one', () => {
    const result = plan([
      market('a', 'Linella 222', 1, 2),
      market('b', 'Linella 35', 1, 1),
    ]);

    expect(result.merges[0]?.keeper.id).toBe('b');
  });

  it('names a single branch after its group', () => {
    const result = plan([market('a', 'Linella 222')]);

    expect(result.merges).toEqual([]);
    expect(result.renames).toEqual([
      { id: 'a', from: 'Linella 222', to: 'Linella', key: 'linella' },
    ]);
  });

  it.each(['OVICO', 'Casa Curata'])('leaves the name %s', (name) => {
    expect(plan([market('a', name)]).renames).toEqual([]);
  });

  it('merges a chain of names at once', () => {
    const result = plan(
      [
        market('a', 'Moldretail'),
        market('b', 'Linella 222'),
        market('c', 'Linella'),
      ],
      [row('b', 'MOLDRETAIL GROUP')],
    );

    expect(result.merges).toHaveLength(1);
    expect([...(result.merges[0]?.keys ?? [])].sort()).toEqual([
      'linella',
      'moldretail',
    ]);
    expect(result.merges[0]?.losers).toHaveLength(2);
  });

  it('leaves the markets of a skipped key', () => {
    const result = plan(
      [market('a', 'Linella', 5), market('b', 'Linella 222')],
      [row('b', 'Linella 222', 'linella')],
      ['linella'],
    );

    expect(result.merges).toEqual([]);
    expect(result.renames).toEqual([]);
    // The one that has the key already keeps it.
    expect(result.names).toEqual([row('a', 'Linella', null)]);
  });

  it('gives a skipped key nobody has to one market', () => {
    const result = plan(
      [market('a', 'Linella 222', 5), market('b', 'Linella')],
      [],
      ['linella'],
    );

    expect(byName(result.names)).toEqual([
      row('a', 'Linella 222', null),
      row('b', 'Linella', 'linella'),
    ]);
  });

  it('does not take the name of a market it keeps', () => {
    // Known as Lidl too, "Linella 222" has a key of its own besides the
    // skipped one; "Linella" stays another market's name.
    const result = plan(
      [market('a', 'Linella'), market('b', 'Linella 222')],
      [row('b', 'Lidl', 'lidl')],
      ['linella'],
    );

    expect(result.merges).toEqual([]);
    expect(result.renames).toEqual([]);
  });

  it('merges a duplicate whose name got no key', () => {
    const result = plan(
      [market('a', 'Linella'), market('b', 'Linella 222')],
      [row('b', 'Linella 222', 'linella'), row('a', 'Linella', null)],
    );

    expect(result.merges[0]?.keeper.id).toBe('a');
    expect(byName(result.names)).toEqual([
      row('a', 'Linella 222', 'linella'),
      row('a', 'Linella', 'linella'),
    ]);
  });

  it('only reports a market with several keys', () => {
    const result = plan(
      [market('a', 'Lidl')],
      [row('a', 'Lidl', 'lidl'), row('a', 'Kaufland', 'kaufland')],
    );

    expect(result).toEqual({
      merges: [],
      renames: [],
      splits: [{ id: 'a', name: 'Lidl', keys: ['lidl', 'kaufland'] }],
      names: [],
    });
  });

  it("gives a market its own name, recorded as another's", () => {
    const result = plan(
      [market('a', 'Linella'), market('b', 'Linella 222')],
      [row('a', 'Linella', 'linella'), row('a', 'LINELLA 222', 'linella')],
      ['linella'],
    );

    expect(result.names).toEqual([row('b', 'LINELLA 222', null)]);
  });

  it('has nothing to do in a finished state', () => {
    expect(
      plan(
        [market('a', 'Linella')],
        [row('a', 'Linella', 'linella'), row('a', 'Linella 222', 'linella')],
      ),
    ).toEqual({ merges: [], renames: [], splits: [], names: [] });
  });

  it('is finished after one run', () => {
    const markets = [
      market('a', 'Linella 222', 1),
      market('b', 'Linella 35', 5),
      market('c', '%'),
    ];
    const first = plan(markets);

    const again = plan(
      [market('b', 'Linella', 6), market('c', '%')],
      first.names,
    );

    expect(again).toEqual({ merges: [], renames: [], splits: [], names: [] });
  });
});
