import { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import type { KnownShops } from './bank-import-preview';
import { planShopChoices, type ShopChoices } from './shop-choices';

const ROWS = [
  ['l222', 'LINELLA 222'],
  ['l35', 'LINELLA 35'],
  ['nea', 'NEA ODOS AE'],
  ['stars', '***'],
  ['blank', '  '],
  ['transfer', 'P2P IVAN', BankTransactionType.TRANSFER],
].map(([id, raw_merchant, type = BankTransactionType.EXPENSE]) =>
  Object.assign(new BankTransaction(), { id, raw_merchant, type }),
);

interface Around {
  shops?: KnownShops;
  billed?: string[];
}
const NO_SHOPS: KnownShops = new Map();

/** `choices` are pairs of a row and a market; every row gets a bill. */
const plan = (
  choices: [transaction_id: string, market_id: string][],
  { shops = NO_SHOPS, billed = ROWS.map(({ id }) => id) }: Around = {},
): ShopChoices =>
  planShopChoices({
    rows: ROWS,
    shops,
    live: new Set(['m1', 'm2']),
    billed: new Set(billed),
    choices: choices.map(([transaction_id, market_id]) => ({
      transaction_id,
      market_id,
    })),
  });

const known = (text: string, market_id: string): KnownShops =>
  new Map([[text, { market_id, name: 'Known', category: null }]]);

const link = (marketId: string, name: string): unknown => ({ marketId, name });
const NOTHING = { links: [], errors: [] };

describe('planShopChoices', () => {
  it('links every billed text of the shop', () => {
    expect(plan([['l35', 'm1']])).toEqual({
      links: [link('m1', 'LINELLA 222'), link('m1', 'LINELLA 35')],
      errors: [],
    });
  });

  it('leaves out a text that gets no bill', () => {
    expect(plan([['l222', 'm1']], { billed: ['l35'] })).toEqual({
      links: [link('m1', 'LINELLA 35')],
      errors: [],
    });
  });

  it('links nothing for a shop without bills', () => {
    expect(plan([['l222', 'm1']], { billed: ['nea'] })).toEqual(NOTHING);
  });

  it('takes one market for two shops', () => {
    const { links, errors } = plan(
      [
        ['nea', 'm1'],
        ['l35', 'm1'],
      ],
      { billed: ['nea', 'l35'] },
    );
    expect(links).toEqual([
      link('m1', 'LINELLA 35'),
      link('m1', 'NEA ODOS AE'),
    ]);
    expect(errors).toEqual([]);
  });

  it('links a text of no words', () => {
    expect(plan([['stars', 'm1']])).toEqual({
      links: [link('m1', '***')],
      errors: [],
    });
  });

  it('accepts a name that leads to the chosen market', () => {
    expect(
      plan([['nea', 'm1']], { shops: known('NEA ODOS AE', 'm1') }),
    ).toEqual(NOTHING);
  });

  const allKnown = (market_id: string, ...texts: string[]): KnownShops =>
    new Map(texts.flatMap((text) => [...known(text, market_id)]));

  it('accepts two shops that lead to the chosen market already', () => {
    const shops = allKnown('m1', 'LINELLA 222', 'LINELLA 35', 'NEA ODOS AE');
    expect(
      plan(
        [
          ['l222', 'm1'],
          ['nea', 'm1'],
        ],
        { shops },
      ),
    ).toEqual(NOTHING);
  });

  it('links a new shop next to one that leads to its market', () => {
    expect(
      plan(
        [
          ['nea', 'm1'],
          ['stars', 'm1'],
        ],
        { shops: known('NEA ODOS AE', 'm1') },
      ),
    ).toEqual({ links: [link('m1', '***')], errors: [] });
  });

  it('links the branches still unknown of a shop known in part', () => {
    expect(
      plan([['l222', 'm1']], { shops: known('LINELLA 222', 'm1') }),
    ).toEqual({ links: [link('m1', 'LINELLA 35')], errors: [] });
  });

  it.each<[string, [string, string][], KnownShops]>([
    ['an unknown id', [['nobody', 'm1']], NO_SHOPS],
    ['a transfer', [['transfer', 'm1']], NO_SHOPS],
    ['a blank purchase', [['blank', 'm1']], NO_SHOPS],
    [
      'the second entry of a shop',
      [
        ['l222', 'm1'],
        ['l222', 'm1'],
      ],
      NO_SHOPS,
    ],
    [
      'the second entry through another branch',
      [
        ['l222', 'm1'],
        ['l35', 'm2'],
      ],
      NO_SHOPS,
    ],
    [
      'the second entry of a known shop, through another branch',
      [
        ['l222', 'm1'],
        ['l35', 'm1'],
      ],
      allKnown('m1', 'LINELLA 222', 'LINELLA 35'),
    ],
    [
      'the second entry of a shop known in part',
      [
        ['l222', 'm1'],
        ['l35', 'm1'],
      ],
      known('LINELLA 222', 'm1'),
    ],
    [
      'a name that leads to another market',
      [['nea', 'm1']],
      known('NEA ODOS AE', 'm2'),
    ],
  ])('refuses %s', (_name, choices, shops) => {
    expect(plan(choices, { shops }).errors).toEqual([
      {
        index: choices.length - 1,
        field: 'shops.transaction_id',
        message: expect.any(String) as string,
      },
    ]);
  });

  it.each([[['nea']], [[]]])(
    'refuses a market that is not live, with bills of %j',
    (billed) => {
      expect(plan([['nea', 'gone']], { billed })).toEqual({
        links: [],
        errors: [
          {
            index: 0,
            field: 'shops.market_id',
            message: expect.any(String) as string,
          },
        ],
      });
    },
  );

  it('reports every bad entry', () => {
    const { errors } = plan([
      ['transfer', 'm1'],
      ['l222', 'm1'],
      ['nea', 'gone'],
      ['l35', 'gone'],
    ]);
    expect(errors.map(({ index, field }) => [index, field])).toEqual([
      [0, 'shops.transaction_id'],
      [2, 'shops.market_id'],
      [3, 'shops.transaction_id'],
      [3, 'shops.market_id'],
    ]);
    expect(JSON.stringify(errors)).not.toMatch(/IVAN|LINELLA|NEA ODOS/i);
  });
});
