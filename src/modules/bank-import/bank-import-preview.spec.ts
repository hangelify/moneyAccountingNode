import { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { Currency } from '../../types/currency.enum';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import { type KnownShops, toPreviewGroups } from './bank-import-preview';

const { NEW, SKIPPED, SKIPPED_BY_USER } = BankTransactionStatus;
const { EXPENSE, INCOME, TRANSFER } = BankTransactionType;

let rowSeq = 0;

function row(fields: Partial<BankTransaction> = {}): BankTransaction {
  return Object.assign(new BankTransaction(), {
    id: `row-${String(++rowSeq)}`,
    operation_date: '2026-06-05',
    amount: '-55.69',
    currency: Currency.MDL,
    raw_merchant: 'LINELLA 222',
    type: EXPENSE,
    status: NEW,
    ...fields,
  });
}

const skipped = (type: BankTransactionType, amount: string): BankTransaction =>
  row({ type, amount, status: SKIPPED });

const NO_SHOPS: KnownShops = new Map();

describe('toPreviewGroups', () => {
  it('answers all five groups for no rows', () => {
    const empty = { count: 0, sum_out: '0.00', sum_in: '0.00', rows: [] };
    expect(toPreviewGroups([], NO_SHOPS)).toEqual({
      new: empty,
      linked: empty,
      maybe_linked: empty,
      already_imported: empty,
      skipped: { ...empty, by_type: [] },
    });
  });

  it('sums both directions apart', () => {
    const groups = toPreviewGroups(
      ['-0.05', '-60000.00', '90000.10'].map((sum) => skipped(TRANSFER, sum)),
      NO_SHOPS,
    );
    expect(groups.skipped).toMatchObject({
      count: 3,
      sum_out: '-60000.05',
      sum_in: '90000.10',
    });
  });

  it('keeps cents of large sums', () => {
    const amount = '-90071992547409.93';
    const groups = toPreviewGroups(
      [row({ amount }), row({ amount })],
      NO_SHOPS,
    );
    expect(groups.new.sum_out).toBe('-180143985094819.86');
  });

  it('splits skipped rows by type', () => {
    const groups = toPreviewGroups(
      [
        skipped(TRANSFER, '-10.00'),
        skipped(INCOME, '3.00'),
        skipped(TRANSFER, '20.00'),
      ],
      NO_SHOPS,
    );
    expect(groups.skipped.by_type).toEqual([
      { type: INCOME, count: 1, sum_out: '0.00', sum_in: '3.00' },
      { type: TRANSFER, count: 2, sum_out: '-10.00', sum_in: '20.00' },
    ]);
  });

  it('puts skipped_by_user among skipped', () => {
    const groups = toPreviewGroups(
      [row({ status: SKIPPED_BY_USER })],
      NO_SHOPS,
    );
    expect(groups.skipped.count).toBe(1);
  });

  it('keeps the order of the statement', () => {
    const rows = [row(), row(), row()];
    expect(
      toPreviewGroups(rows, NO_SHOPS).new.rows.map(({ id }) => id),
    ).toEqual(rows.map(({ id }) => id));
  });

  describe('the merchant', () => {
    const shown = (
      fields: Partial<BankTransaction>,
      shops = NO_SHOPS,
    ): unknown => {
      const [first] = toPreviewGroups([row(fields)], shops).new.rows;
      return { merchant: first?.merchant, category: first?.category };
    };

    it('is the name a known shop has in the household', () => {
      const category = {
        category_id: 'category',
        sub_category_id: null,
        source: MarketCategorySource.USER,
      };
      const shops: KnownShops = new Map([
        ['LINELLA 222', { market_id: 'market', name: 'Линелла', category }],
      ]);
      expect(shown({}, shops)).toEqual({ merchant: 'Линелла', category });
    });

    it('is the cleaned name of an unknown shop', () => {
      expect(shown({})).toEqual({ merchant: 'Linella', category: null });
    });

    it("falls back to the bank's text", () => {
      expect(shown({ raw_merchant: '***' })).toEqual({
        merchant: '***',
        category: null,
      });
    });

    it.each(Object.values(BankTransactionType).filter((t) => t !== EXPENSE))(
      "is the bank's text of a %s",
      (type) => {
        const raw_merchant = 'P2P de iesire de pe cardul 1234';
        expect(shown({ type, raw_merchant })).toEqual({
          merchant: raw_merchant,
          category: null,
        });
      },
    );
  });
});
