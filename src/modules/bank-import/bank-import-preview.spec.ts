import { BankTransaction } from '../../entities/bank-transaction.entity';
import { Category } from '../../entities/category.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { BillSource } from '../../types/bill-source.enum';
import { Currency } from '../../types/currency.enum';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import type { BankMatch } from '../bill';
import { type KnownShops, toPreviewGroups } from './bank-import-preview';

type Refs = Parameters<typeof toPreviewGroups>[2];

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
const NO_REFS: Refs = { categories: new Map(), subCats: new Map() };
const NO_MATCHES = new Map<string, BankMatch>();

describe('toPreviewGroups', () => {
  it('answers all five groups for no rows', () => {
    const empty = { count: 0, sum_out: '0.00', sum_in: '0.00', rows: [] };
    expect(toPreviewGroups([], NO_SHOPS, NO_REFS, NO_MATCHES)).toEqual({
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
      NO_REFS,
      NO_MATCHES,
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
      NO_REFS,
      NO_MATCHES,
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
      NO_REFS,
      NO_MATCHES,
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
      NO_REFS,
      NO_MATCHES,
    );
    expect(groups.skipped.count).toBe(1);
  });

  it('keeps the order of the statement', () => {
    const rows = [row(), row(), row()];
    expect(
      toPreviewGroups(rows, NO_SHOPS, NO_REFS, NO_MATCHES).new.rows.map(
        ({ id }) => id,
      ),
    ).toEqual(rows.map(({ id }) => id));
  });

  describe('the merchant', () => {
    const shown = (
      fields: Partial<BankTransaction>,
      shops = NO_SHOPS,
    ): unknown => {
      const [first] = toPreviewGroups([row(fields)], shops, NO_REFS, NO_MATCHES)
        .new.rows;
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
      expect(shown({}, shops)).toEqual({
        merchant: 'Линелла',
        category: { ...category, confidence: null },
      });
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

  describe('the category', () => {
    const { USER, AI } = MarketCategorySource;
    const food = Object.assign(new Category(), { id: 'food' });
    const home = Object.assign(new Category(), { id: 'home' });
    const bread = Object.assign(new SubCategory(), {
      id: 'bread',
      category: food,
    });
    const lamps = Object.assign(new SubCategory(), {
      id: 'lamps',
      category: home,
    });
    const refs: Refs = {
      categories: new Map([food, home].map((c) => [c.id, c])),
      subCats: new Map([bread, lamps].map((c) => [c.id, c])),
    };
    const suggested = {
      category: food,
      sub_category: bread,
      category_confidence: 0.8,
    };

    const categoryOf = (
      fields: Partial<BankTransaction>,
      shops = NO_SHOPS,
      known = refs,
    ): unknown =>
      toPreviewGroups([row(fields)], shops, known, NO_MATCHES).new.rows[0]
        ?.category;

    it('is the one the shop remembers', () => {
      const category = {
        category_id: 'home',
        sub_category_id: null,
        source: USER,
      };
      const shops: KnownShops = new Map([
        ['LINELLA 222', { market_id: 'm', name: 'Linella', category }],
      ]);
      expect(categoryOf(suggested, shops)).toEqual({
        ...category,
        confidence: null,
      });
    });

    it('is the suggestion for a shop without one', () => {
      const suggestion = {
        category_id: 'food',
        sub_category_id: 'bread',
        source: AI,
        confidence: 0.8,
      };
      expect(categoryOf(suggested)).toEqual(suggestion);
      const shops: KnownShops = new Map([
        ['LINELLA 222', { market_id: 'm', name: 'Linella', category: null }],
      ]);
      expect(categoryOf(suggested, shops)).toEqual(suggestion);
    });

    it('is null when the AI was not sure', () => {
      expect(categoryOf({ ...suggested, category_confidence: 0.5 })).toBeNull();
      expect(categoryOf({ category_confidence: 0 })).toBeNull();
    });

    it('is null once the suggested category is deleted', () => {
      expect(categoryOf(suggested, NO_SHOPS, NO_REFS)).toBeNull();
    });

    it('loses a deleted sub-category only', () => {
      const withoutSub = {
        category_id: 'food',
        sub_category_id: null,
        source: AI,
        confidence: 0.8,
      };
      expect(
        categoryOf(suggested, NO_SHOPS, { ...refs, subCats: new Map() }),
      ).toEqual(withoutSub);
      expect(categoryOf({ ...suggested, sub_category: lamps })).toEqual(
        withoutSub,
      );
    });

    it('is null for anything but an expense', () => {
      expect(categoryOf({ ...suggested, type: TRANSFER })).toBeNull();
    });
  });

  describe('a matched bill (HAN-80)', () => {
    const match = (level: BankMatch['level']): BankMatch => ({
      level,
      reasons: ['same_amount', 'same_market'],
      bill: {
        id: 'bill',
        amount: 55.69,
        currency: Currency.MDL,
        bill_date: '2026-06-05',
        market_id: 'market',
        market_name: 'Linella',
        source: BillSource.PHOTO,
        created_by_name: 'Ana',
      },
    });

    it('moves the row to its group', () => {
      const [sure, doubtful, alone] = [
        row({ amount: '-1.00' }),
        row({ amount: '-2.00' }),
        row({ amount: '-4.00' }),
      ];
      const groups = toPreviewGroups(
        [sure, doubtful, alone],
        NO_SHOPS,
        NO_REFS,
        new Map([
          [sure.id, match('strong')],
          [doubtful.id, match('weak')],
        ]),
      );
      expect(groups).toMatchObject({
        linked: { count: 1, sum_out: '-1.00', rows: [{ id: sure.id }] },
        maybe_linked: {
          count: 1,
          sum_out: '-2.00',
          rows: [{ id: doubtful.id }],
        },
        new: {
          count: 1,
          sum_out: '-4.00',
          rows: [{ id: alone.id, candidate_bill: null }],
        },
      });
    });

    it('is shown without its market id', () => {
      const bought = row();
      const { linked } = toPreviewGroups(
        [bought],
        NO_SHOPS,
        NO_REFS,
        new Map([[bought.id, match('strong')]]),
      );
      expect(linked.rows[0]?.candidate_bill).toEqual({
        id: 'bill',
        bill_date: '2026-06-05',
        total_amount: 55.69,
        currency: 'MDL',
        market_name: 'Linella',
        created_by_name: 'Ana',
        source: 'photo',
        reasons: ['same_amount', 'same_market'],
      });
    });

    it('does not change the category', () => {
      const bought = row();
      const category = {
        category_id: 'food',
        sub_category_id: null,
        source: MarketCategorySource.USER,
      };
      const shops: KnownShops = new Map([
        ['LINELLA 222', { market_id: 'market', name: 'Linella', category }],
      ]);
      const { linked } = toPreviewGroups(
        [bought],
        shops,
        NO_REFS,
        new Map([[bought.id, match('strong')]]),
      );
      expect(linked.rows[0]?.category).toEqual({
        ...category,
        confidence: null,
      });
    });

    it('is not looked for behind a row imported before', () => {
      const { already_imported } = toPreviewGroups(
        [row({ status: BankTransactionStatus.ALREADY_IMPORTED })],
        NO_SHOPS,
        NO_REFS,
        NO_MATCHES,
      );
      expect(already_imported.rows).toMatchObject([{ candidate_bill: null }]);
    });
  });
});
