import { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import type { KnownShops } from './bank-import-preview';
import { unknownShops } from './unknown-shops';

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
    status: BankTransactionStatus.NEW,
    ...fields,
  });
}

describe('unknownShops', () => {
  it('lists a shop once for its branches', () => {
    const rows = [
      row('1', 'LINELLA 222'),
      row('2', 'NEA ODOS AE'),
      row('3', 'LINELLA 35'),
    ];
    expect(unknownShops(rows, NO_SHOPS)).toEqual([
      { name: 'Linella', text: 'LINELLA 222', rowIds: ['1', '3'] },
      { name: 'Nea Odos', text: 'NEA ODOS AE', rowIds: ['2'] },
    ]);
  });

  it.each([
    null,
    {
      category_id: 'c',
      sub_category_id: null,
      source: MarketCategorySource.USER,
    },
  ])('leaves out a known shop with the category %j', (category) => {
    const shops: KnownShops = new Map([
      ['ABC', { market_id: 'm', name: 'Abc', category }],
    ]);
    expect(unknownShops([row('1', 'ABC')], shops)).toEqual([]);
  });

  it.each([TRANSFER, INCOME])('leaves out a %s', (type) => {
    expect(unknownShops([row('1', 'ABC', { type })], NO_SHOPS)).toEqual([]);
  });

  it('keeps rows of any status', () => {
    const rows = [
      row('1', 'ABC', { status: BankTransactionStatus.ALREADY_IMPORTED }),
    ];
    expect(unknownShops(rows, NO_SHOPS)).toMatchObject([{ rowIds: ['1'] }]);
  });

  it('takes a text of no words as it is', () => {
    const rows = [row('1', '***'), row('2', '**'), row('3', '***')];
    expect(unknownShops(rows, NO_SHOPS)).toEqual([
      { name: '***', text: '***', rowIds: ['1', '3'] },
      { name: '**', text: '**', rowIds: ['2'] },
    ]);
  });

  it('leaves out a blank text', () => {
    expect(unknownShops([row('1', '  ')], NO_SHOPS)).toEqual([]);
  });
});
