import { BankTransaction } from '../../entities/bank-transaction.entity';
import { Category } from '../../entities/category.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import { numberCategories } from '../bill';
import type { KnownShops } from './bank-import-preview';
import { type AskedShop, readAnswers, shopsToAsk } from './shop-categories';

const { NEW, ALREADY_IMPORTED } = BankTransactionStatus;
const { EXPENSE, INCOME, TRANSFER } = BankTransactionType;

const NO_SHOPS: KnownShops = new Map();

function row(
  id: string,
  raw_merchant: string,
  fields: Partial<BankTransaction> = {},
): BankTransaction {
  return Object.assign(new BankTransaction(), {
    id,
    raw_merchant,
    type: EXPENSE,
    status: NEW,
    ...fields,
  });
}

describe('shopsToAsk', () => {
  it('asks once for the branches of a shop', () => {
    const rows = [row('1', 'LINELLA 222'), row('2', 'LINELLA 35')];
    expect(shopsToAsk(rows, NO_SHOPS)).toEqual([
      { name: 'Linella', rowIds: ['1', '2'] },
    ]);
  });

  it('groups the rows of a known shop', () => {
    const shop = { market_id: 'm', name: 'Corner', category: null };
    const shops: KnownShops = new Map([
      ['ABC', shop],
      ['XYZ', shop],
    ]);
    const rows = [row('1', 'ABC'), row('2', 'XYZ')];
    expect(shopsToAsk(rows, shops)).toEqual([
      { name: 'Abc', rowIds: ['1', '2'] },
    ]);
  });

  it.each(Object.values(MarketCategorySource))(
    'leaves out a shop with a category by %s',
    (source) => {
      const category = { category_id: 'c', sub_category_id: null, source };
      const shops: KnownShops = new Map([
        ['ABC', { market_id: 'm', name: 'Abc', category }],
      ]);
      expect(shopsToAsk([row('1', 'ABC')], shops)).toEqual([]);
    },
  );

  it.each([TRANSFER, INCOME])('leaves out a %s', (type) => {
    expect(shopsToAsk([row('1', 'ABC', { type })], NO_SHOPS)).toEqual([]);
  });

  it('leaves out a row asked before', () => {
    const asked = row('1', 'ABC', { category_confidence: 0 });
    expect(shopsToAsk([asked], NO_SHOPS)).toEqual([]);
  });

  it('needs a new row', () => {
    const rows = [row('1', 'ABC', { status: ALREADY_IMPORTED })];
    expect(shopsToAsk(rows, NO_SHOPS)).toEqual([]);
  });

  it('takes the other rows of an asked shop', () => {
    const rows = [
      row('1', 'LINELLA 222', { status: ALREADY_IMPORTED }),
      row('2', 'LINELLA 35'),
    ];
    expect(shopsToAsk(rows, NO_SHOPS)[0]?.rowIds).toEqual(['1', '2']);
  });

  it('leaves out a blank name', () => {
    expect(shopsToAsk([row('1', '***')], NO_SHOPS)).toEqual([]);
  });

  it('cuts a long name', () => {
    const [shop] = shopsToAsk([row('1', 'a'.repeat(400))], NO_SHOPS);
    expect(shop?.name).toHaveLength(100);
  });

  it('puts the shops with most new rows first', () => {
    const rows = ['Alpha', 'Beta', 'Gamma', 'Beta'].map((name, i) =>
      row(String(i), name),
    );
    expect(shopsToAsk(rows, NO_SHOPS).map(({ name }) => name)).toEqual([
      'Beta',
      'Alpha',
      'Gamma',
    ]);
  });

  it('counts only new rows for the order', () => {
    const rows = [
      row('1', 'Alpha'),
      row('2', 'Alpha', { status: ALREADY_IMPORTED }),
      row('3', 'Alpha', { status: ALREADY_IMPORTED }),
      row('4', 'Beta'),
      row('5', 'Beta'),
    ];
    expect(shopsToAsk(rows, NO_SHOPS)[0]?.name).toBe('Beta');
  });

  it('returns every shop', () => {
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    const rows = Array.from({ length: 301 }, (_, i) => {
      const first = letters.charAt(Math.floor(i / 26));
      return row(String(i), `Zq${first}${letters.charAt(i % 26)}`);
    });
    expect(shopsToAsk(rows, NO_SHOPS)).toHaveLength(301);
  });
});

describe('readAnswers', () => {
  const food = Object.assign(new Category(), { id: 'food', name: 'Food' });
  const home = Object.assign(new Category(), { id: 'home', name: 'Home' });
  const bread = Object.assign(new SubCategory(), {
    id: 'bread',
    name: 'Bread',
    category: food,
  });
  /** Bread 1, Food 2, Home 3. */
  const numbering = numberCategories([food, home], [bread]);
  const asked: AskedShop[] = [
    { name: 'Linella', rowIds: ['1', '2'] },
    { name: 'Abc', rowIds: ['3'] },
  ];

  const suggestion = (
    id: string,
    confidence: number,
    category_id: string | null = null,
    sub_category_id: string | null = null,
  ): unknown => ({ id, category_id, sub_category_id, confidence });

  /** What the first shop's rows get; the second shop has no answer. */
  const expectFirst = (
    answers: number[][],
    confidence: number,
    category: string | null = null,
    sub: string | null = null,
  ): void => {
    expect(readAnswers(asked, answers, numbering)).toEqual([
      suggestion('1', confidence, category, sub),
      suggestion('2', confidence, category, sub),
      suggestion('3', 0),
    ]);
  };

  it('takes a sub-category with its category', () => {
    expectFirst([[1, 1, 90]], 0.9, 'food', 'bread');
  });

  it('takes a category alone', () => {
    expectFirst([[1, 3, 60]], 0.6, 'home');
  });

  it('leaves an unsure one without a category', () => {
    expectFirst([[1, 3, 59]], 0.59);
  });

  it('drops an unknown number', () => {
    expectFirst([[1, 99, 90]], 0.9);
  });

  it.each([101, -1])('needs a confidence from 0 to 100, not %d', (percent) => {
    expectFirst([[1, 3, percent]], 0);
  });

  it.each([[[]], [[1, 3]], [[1, 3, 90, 1]], [[1, 3, 0.9]]])(
    'drops what is not three whole numbers: %j',
    (answer) => {
      expectFirst([answer], 0);
    },
  );

  it('keeps the first of two answers', () => {
    expectFirst(
      [
        [1, 2, 90],
        [1, 3, 95],
      ],
      0.9,
      'food',
    );
  });

  it('ignores a shop it did not ask about', () => {
    expectFirst([[7, 3, 90]], 0);
  });

  it('marks a shop without an answer', () => {
    expectFirst([], 0);
  });
});
