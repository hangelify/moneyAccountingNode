import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { Category } from '../../entities/category.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { Currency } from '../../types/currency.enum';
import { BillSource } from '../../types/bill-source.enum';
import type { CandidateBill } from '../bill';
import { chargesOf } from './bill-charges';
import { type ConfirmPlan, planConfirm } from './confirm-plan';
import {
  ImportAction,
  type ImportDecisionDto,
  LinkMain,
} from './dto/confirm-bank-import.dto';

const { CREATE, SKIP, RESTORE, LINK } = ImportAction;
const { NEW, SKIPPED, ALREADY_IMPORTED } = BankTransactionStatus;

const row = (id: string, over: Partial<BankTransaction>): BankTransaction =>
  ({
    id,
    operation_date: '2026-06-05',
    amount: '-55.69',
    currency: Currency.MDL,
    original_amount: null,
    original_currency: null,
    raw_merchant: 'LINELLA 222',
    type: BankTransactionType.EXPENSE,
    status: NEW,
    ...over,
  }) as BankTransaction;

const P = row('P', { row_index: 0 });
const T = row('T', {
  row_index: 1,
  amount: '-100.00',
  raw_merchant: 'P2P de iesire',
  type: BankTransactionType.TRANSFER,
  status: SKIPPED,
});
const I = row('I', {
  row_index: 2,
  amount: '10.00',
  raw_merchant: 'P2P de intrare',
  type: BankTransactionType.INCOME,
  status: SKIPPED,
});
const D = row('D', { row_index: 3, status: ALREADY_IMPORTED });
const ROWS = [P, T, I, D];

const decide = (
  transaction_id: string,
  action: ImportAction,
  over: Partial<ImportDecisionDto> = {},
): ImportDecisionDto => ({ transaction_id, action, ...over });

interface Setup {
  rows?: BankTransaction[];
  before?: Record<string, BankTransactionStatus>;
  spent?: string[];
  bills?: CandidateBill[];
  /** The household's bills to refuse; false for a deleted one. */
  refusable?: Record<string, boolean>;
}

const plan = (
  decisions: ImportDecisionDto[],
  {
    rows = ROWS,
    before = {},
    spent = [],
    bills = [],
    refusable = {},
  }: Setup = {},
): ConfirmPlan =>
  planConfirm({
    rows,
    before: new Map(rows.map(({ id, status }) => [id, before[id] ?? status])),
    spent: new Set(spent),
    decisions,
    charges: chargesOf(rows, new Map()),
    bills,
    refusable: new Map(Object.entries(refusable)),
  });

const errorsOf = (
  decisions: ImportDecisionDto[],
  setup?: Setup,
): [number, string][] =>
  plan(decisions, setup).errors.map(({ index, field }) => [index, field]);

const skipP = decide('P', SKIP);

describe('planConfirm', () => {
  it('follows the groups without decisions', () => {
    expect(plan([])).toEqual({
      expenses: [
        {
          row: P,
          expense: {
            index: null,
            bill_date: '2026-06-05',
            amount: 55.69,
            currency: 'MDL',
            merchant: 'LINELLA 222',
            remember_category: true,
          },
        },
      ],
      links: [],
      skipped: [],
      refused: [],
      errors: [],
    });
  });

  it('takes the currency of the purchase', () => {
    const abroad = row('P', {
      amount: '-831.16',
      original_amount: '-40.70',
      original_currency: Currency.EUR,
    });
    expect(plan([], { rows: [abroad] }).expenses).toMatchObject([
      { expense: { amount: 40.7, currency: 'EUR' } },
    ]);
  });

  it("takes the debited amount in the account's currency", () => {
    const withdrawal = row('W', {
      amount: '-5005.00',
      original_amount: '-5000.00',
      original_currency: Currency.MDL,
      type: BankTransactionType.CASH_WITHDRAWAL,
      status: SKIPPED,
    });
    expect(
      plan([decide('W', RESTORE, { name: 'Наличные' })], {
        rows: [withdrawal],
      }).expenses,
    ).toMatchObject([{ expense: { amount: 5005, currency: 'MDL' } }]);
  });

  it("passes the user's choice on", () => {
    const choice = {
      category_id: 'food',
      sub_category_id: 'bread',
      group_id: 'pets',
      remember_category: false,
    };
    const { expenses, errors } = plan([decide('P', CREATE, choice)]);
    expect(errors).toEqual([]);
    expect(expenses).toMatchObject([{ expense: { index: 0, ...choice } }]);
  });

  describe('a suggestion of the AI (HAN-79)', () => {
    const suggestion = {
      category: Object.assign(new Category(), { id: 'food' }),
      sub_category: Object.assign(new SubCategory(), { id: 'bread' }),
      category_confidence: 0.8,
    };

    it.each<[string, BankTransactionStatus, ImportDecisionDto[]]>([
      ['without a decision', NEW, []],
      ['with create', NEW, [decide('P', CREATE)]],
      ['with restore', ALREADY_IMPORTED, [decide('P', RESTORE)]],
    ])('passes the suggestion on %s', (_name, status, decisions) => {
      const suggested = row('P', { status, ...suggestion });
      const { expenses } = plan(decisions, { rows: [suggested] });
      expect(expenses).toMatchObject([
        {
          expense: {
            suggested: { category_id: 'food', sub_category_id: 'bread' },
            category_id: undefined,
          },
        },
      ]);
    });

    it('has none for a transfer', () => {
      const { expenses } = plan([decide('T', RESTORE, { name: 'Аренда' })], {
        rows: [Object.assign({}, T, suggestion)],
      });
      expect(expenses[0]?.expense.suggested).toBeUndefined();
    });

    it('has none when the AI was not sure', () => {
      const unsure = row('P', { ...suggestion, category_confidence: 0.5 });
      const { expenses } = plan([], { rows: [unsure] });
      expect(expenses[0]?.expense.suggested).toBeUndefined();
    });
  });

  describe('no_category (HAN-79)', () => {
    const NO = { no_category: true };

    it.each<[string, string, ImportAction, Partial<ImportDecisionDto>]>([
      ['create', 'P', CREATE, {}],
      ['restore', 'D', RESTORE, {}],
      ['a group', 'P', CREATE, { group_id: 'pets' }],
      ['remember_category', 'P', CREATE, { remember_category: true }],
      ['a named transfer', 'T', RESTORE, { name: 'Аренда' }],
      ['a grouped transfer', 'T', RESTORE, { group_id: 'pets' }],
    ])('goes with %s', (_name, id, action, over) => {
      const passed = { ...NO, ...over };
      const { expenses, errors } = plan([decide(id, action, passed)], {
        rows: ROWS.filter((r) => r.id === id),
      });
      expect(errors).toEqual([]);
      expect(expenses).toMatchObject([{ expense: passed }]);
    });

    it.each<[string, ImportDecisionDto, string[]]>([
      [
        'a category',
        decide('P', CREATE, { ...NO, category_id: 'a' }),
        ['category_id'],
      ],
      [
        'a sub-category',
        decide('P', CREATE, { ...NO, sub_category_id: 'b' }),
        ['sub_category_id'],
      ],
      [
        'both',
        decide('P', CREATE, { ...NO, category_id: 'a', sub_category_id: 'b' }),
        ['category_id', 'sub_category_id'],
      ],
      [
        'parts',
        decide('P', CREATE, { ...NO, split: [{ amount: 1 }, { amount: 2 }] }),
        ['split'],
      ],
      ['skip', decide('P', SKIP, NO), ['no_category']],
      ['a transfer without a name', decide('T', RESTORE, NO), ['name']],
    ])('is refused with %s', (_name, decision, fields) => {
      expect(errorsOf([decision])).toEqual(fields.map((field) => [0, field]));
    });

    it('keeps the refusal of a row found again', () => {
      const found = row('P', { status: ALREADY_IMPORTED });
      expect(
        plan([decide('P', CREATE, NO)], { rows: [found], before: { P: NEW } }),
      ).toEqual({
        expenses: [],
        links: [],
        skipped: [],
        refused: ['LINELLA 222'],
        errors: [],
      });
    });

    it.each([false, null])('means nothing when %s', (value) => {
      const off = { no_category: value } as Partial<ImportDecisionDto>;
      const category = { category_id: 'a' };
      expect(plan([decide('P', CREATE, { ...off, ...category })])).toEqual(
        plan([decide('P', CREATE, category)]),
      );
      expect(plan([decide('P', SKIP, off)])).toEqual(plan([skipP]));
    });
  });

  it('passes the parts on', () => {
    const split = [
      { category_id: 'food', amount: 50 },
      { group_id: 'pets', amount: 5.69 },
    ];
    expect(plan([decide('P', CREATE, { split })]).expenses).toMatchObject([
      { expense: { split } },
    ]);
  });

  it('skips any row', () => {
    const { expenses, skipped, errors } = plan([
      skipP,
      decide('T', SKIP),
      decide('D', SKIP, { remember_category: true }),
    ]);
    expect(skipped).toEqual([P, T, D]);
    expect([expenses, errors]).toEqual([[], []]);
  });

  it('restores a transfer', () => {
    const { expenses, errors } = plan([
      skipP,
      decide('T', RESTORE, { name: 'Аренда' }),
    ]);
    expect(errors).toEqual([]);
    expect(expenses).toMatchObject([
      { row: T, expense: { merchant: null, name: 'Аренда', amount: 100 } },
    ]);
  });

  it.each<[string, Partial<ImportDecisionDto>]>([
    ['a category', { category_id: 'food' }],
    ['a sub-category', { sub_category_id: 'bread' }],
    ['a group', { group_id: 'pets' }],
    ['parts', { split: [{ amount: 1 }, { amount: 99 }] }],
  ])('restores with %s alone', (_name, over) => {
    const { expenses, errors } = plan([skipP, decide('T', RESTORE, over)]);
    expect(errors).toEqual([]);
    expect(expenses).toMatchObject([{ row: T, expense: over }]);
  });

  it('restores a purchase that came before', () => {
    const { expenses, errors } = plan([skipP, decide('D', RESTORE)]);
    expect(errors).toEqual([]);
    expect(expenses).toMatchObject([
      { row: D, expense: { merchant: 'LINELLA 222' } },
    ]);
  });

  it.each([[[]], [[decide('P', CREATE)]]])(
    'leaves a row found again',
    (decisions) => {
      const found = row('P', { status: ALREADY_IMPORTED });
      expect(plan(decisions, { rows: [found], before: { P: NEW } })).toEqual({
        expenses: [],
        links: [],
        skipped: [],
        refused: [],
        errors: [],
      });
    },
  );

  it('restores and skips a row found again', () => {
    const found = Object.assign({}, T, { status: ALREADY_IMPORTED });
    const setup = { rows: [found], before: { T: SKIPPED } };
    expect(
      plan([decide('T', RESTORE, { name: 'Аренда' })], setup).expenses,
    ).toMatchObject([{ row: found }]);
    expect(plan([decide('T', SKIP)], setup).skipped).toEqual([found]);
  });

  it('keeps the order of the statement', () => {
    const { expenses } = plan([
      decide('D', RESTORE),
      decide('T', RESTORE, { name: 'Аренда' }),
      decide('P', CREATE),
    ]);
    expect(expenses.map((e) => [e.row.id, e.expense.index])).toEqual([
      ['P', 2],
      ['T', 1],
      ['D', 0],
    ]);
  });

  it('treats null as absent', () => {
    const nulls = {
      category_id: null,
      sub_category_id: null,
      group_id: null,
      split: null,
      name: null,
      remember_category: null,
    } as unknown as Partial<ImportDecisionDto>;
    expect(plan([decide('P', CREATE, nulls)])).toEqual(
      plan([decide('P', CREATE)]),
    );
    expect(errorsOf([decide('P', SKIP, nulls)])).toEqual([]);
    expect(errorsOf([decide('T', RESTORE, nulls)])).toEqual([[0, 'name']]);
  });

  it('reports every bad decision', () => {
    const { expenses, skipped, errors } = plan([
      decide('X', CREATE),
      skipP,
      decide('P', CREATE),
      decide('T', CREATE),
      decide('D', CREATE),
      decide('I', RESTORE, { name: 'Аренда' }),
    ]);
    expect(errors.map(({ index, field }) => [index, field])).toEqual([
      [0, 'transaction_id'],
      [2, 'transaction_id'],
      [3, 'action'],
      [4, 'action'],
      [5, 'action'],
    ]);
    expect(expenses).toEqual([]);
    expect(skipped).toEqual([P]);
    expect(JSON.stringify(errors)).not.toMatch(/P2P|LINELLA/);
  });

  const split = [{ amount: 1 }, { amount: 2 }];
  const target = { category_id: 'a', sub_category_id: 'b', group_id: 'c' };
  it.each<[string, ImportDecisionDto, string[]]>([
    ['restore of a new row', decide('P', RESTORE), ['action']],
    ['restore without a name', decide('T', RESTORE), ['name']],
    ['a name with create', decide('P', CREATE, { name: 'x' }), ['name']],
    [
      'a name of a restored purchase',
      decide('D', RESTORE, { name: 'x' }),
      ['name'],
    ],
    [
      'a target with parts',
      decide('P', CREATE, { split, ...target }),
      ['category_id', 'sub_category_id', 'group_id'],
    ],
    [
      'fields with skip',
      decide('P', SKIP, { split, name: 'x', ...target }),
      ['category_id', 'sub_category_id', 'group_id', 'split', 'name'],
    ],
  ])('refuses %s', (_name, decision, fields) => {
    const { expenses, skipped, errors } = plan([decision], {
      rows: ROWS.filter(({ id }) => id === decision.transaction_id),
    });
    expect(errors.map(({ field }) => field)).toEqual(fields);
    expect([expenses, skipped]).toEqual([[], []]);
  });

  it('refuses any received amount', () => {
    const back = row('R', {
      amount: '5.00',
      type: BankTransactionType.TRANSFER,
      status: SKIPPED,
    });
    expect(
      errorsOf([decide('R', RESTORE, { name: 'x' })], { rows: [back] }),
    ).toEqual([[0, 'action']]);
  });

  it('refuses to restore what is a bill already', () => {
    expect(errorsOf([decide('D', RESTORE)], { spent: ['D'] })).toEqual([
      [0, 'action'],
    ]);
  });

  describe('links (HAN-288)', () => {
    const bill = (
      id: string,
      over: Partial<CandidateBill> = {},
    ): CandidateBill => ({
      id,
      amount: 55.69,
      currency: Currency.MDL,
      bill_date: '2026-06-05',
      market_id: 'market',
      market_name: 'Linella',
      source: BillSource.PHOTO,
      created_by_name: null,
      ...over,
    });
    const B = bill('B');
    const Q = row('Q', { row_index: 4 });
    const TWO = { rows: [P, Q], bills: [B] };
    const link = (
      id: string,
      bill_id?: string,
      over: Partial<ImportDecisionDto> = {},
    ): ImportDecisionDto => decide(id, LINK, { bill_id, ...over });

    /** What becomes of the rows: the bill each is linked to, the new bills. */
    const outcome = (
      decisions: ImportDecisionDto[],
      setup: Setup,
    ): Record<string, unknown> => {
      const { links, expenses, errors } = plan(decisions, setup);
      return {
        links: links.map((made) => [made.row.id, made.bill.id]),
        created: expenses.map(({ row: { id } }) => id),
        errors: errors.map(({ index, field }) => [index, field]),
      };
    };

    it('links a sure row by default', () => {
      const { links, expenses } = plan([], { rows: [P], bills: [B] });
      expect(links).toEqual([{ row: P, bill: B, index: null, main: 'bill' }]);
      expect(expenses).toEqual([]);
    });

    it('makes a bill of a doubtful row', () => {
      const bills = [bill('B', { market_name: 'KFC' })];
      expect(outcome([], { rows: [P], bills })).toEqual({
        links: [],
        created: ['P'],
        errors: [],
      });
    });

    it('links by a decision', () => {
      const other = bill('B', {
        amount: 7,
        bill_date: '2026-01-01',
        market_name: 'KFC',
      });
      expect(
        plan([skipP, link('Q', 'B')], { rows: [P, Q], bills: [other] }).links,
      ).toEqual([{ row: Q, bill: other, index: 1, main: 'bill' }]);
    });

    it('gives a bill to its explicit link first', () => {
      expect(outcome([link('Q', 'B')], TWO)).toEqual({
        links: [['Q', 'B']],
        created: ['P'],
        errors: [],
      });
      const bills = [B, bill('C', { bill_date: '2026-06-06' })];
      expect(outcome([link('Q', 'B')], { rows: [P, Q], bills })).toEqual({
        links: [
          ['P', 'C'],
          ['Q', 'B'],
        ],
        created: [],
        errors: [],
      });
    });

    it.each([
      [CREATE, ['P']],
      [SKIP, []],
    ])('passes on a bill refused with %s', (action, created) => {
      expect(outcome([decide('P', action)], TWO)).toEqual({
        links: [['Q', 'B']],
        created,
        errors: [],
      });
    });

    it.each(['B', 'gone'])('leaves a row found again alone', (billId) => {
      const found = row('P', { status: ALREADY_IMPORTED, row_index: 0 });
      expect(
        outcome([link('P', billId)], {
          rows: [found, Q],
          bills: [B],
          before: { P: NEW },
        }),
      ).toEqual({ links: [['Q', 'B']], created: [], errors: [] });
    });

    const split = [{ amount: 1 }, { amount: 2 }];
    it.each<[string, ImportDecisionDto, string[]]>([
      ['without a bill', link('P'), ['bill_id']],
      ['to a bill that is not free', link('P', 'gone'), ['bill_id']],
      ['of a transfer', link('T', 'B'), ['action']],
      ['of a row imported before', link('D', 'B'), ['action']],
      [
        'with a target',
        link('P', 'B', {
          category_id: 'a',
          sub_category_id: 'b',
          group_id: 'c',
        }),
        ['category_id', 'sub_category_id', 'group_id'],
      ],
      ['with parts', link('P', 'B', { split }), ['split']],
      [
        'without a category',
        link('P', 'B', { no_category: true }),
        ['no_category'],
      ],
      ['with a name', link('P', 'B', { name: 'x' }), ['name']],
    ])('refuses a link %s', (_name, decision, fields) => {
      expect(errorsOf([decision], { bills: [B] })).toEqual(
        fields.map((field) => [0, field]),
      );
    });

    it('refuses a second link to a bill', () => {
      expect(errorsOf([link('Q', 'B'), link('P', 'B')], TWO)).toEqual([
        [1, 'bill_id'],
      ]);
    });

    it.each([
      ['P', CREATE],
      ['P', SKIP],
      ['D', RESTORE],
    ])('refuses a bill of row %s with %s', (id, action) => {
      expect(
        errorsOf([decide(id, action, { bill_id: 'B' })], { bills: [B] }),
      ).toEqual([[0, 'bill_id']]);
    });

    it('treats null as absent', () => {
      const nulls = {
        category_id: null,
        split: null,
        name: null,
        no_category: null,
      } as unknown as Partial<ImportDecisionDto>;
      expect(errorsOf([link('P', 'B', nulls)], TWO)).toEqual([]);
      const noBill = { bill_id: null } as unknown as Partial<ImportDecisionDto>;
      expect(errorsOf([decide('P', CREATE, noBill)], TWO)).toEqual([]);
      expect(errorsOf([decide('P', LINK, noBill)], TWO)).toEqual([
        [0, 'bill_id'],
      ]);
    });

    describe('with the bank expense as the main one', () => {
      const main = LinkMain.BANK;

      it('makes a bill of the debited sum that replaces the other', () => {
        const fee = row('P', {
          row_index: 0,
          amount: '-5005.00',
          original_amount: '-5000.00',
          original_currency: Currency.MDL,
        });
        const receipt = bill('B', { amount: 5000 });
        const { links, expenses, errors } = plan([link('P', 'B', { main })], {
          rows: [fee, Object.assign({}, fee, { id: 'Q', row_index: 1 })],
          bills: [receipt],
        });
        expect(errors).toEqual([]);
        expect(links).toEqual([{ row: fee, bill: receipt, index: 0, main }]);
        expect(expenses).toMatchObject([
          {
            row: fee,
            replacedBillId: 'B',
            expense: { amount: 5005, index: 0 },
          },
          { row: { id: 'Q' }, expense: { index: null } },
        ]);
        expect(expenses[1]).not.toHaveProperty('replacedBillId');
      });

      it.each<[string, Partial<ImportDecisionDto>]>([
        ['a category', { category_id: 'a', sub_category_id: 'b' }],
        ['a group', { group_id: 'c' }],
        ['parts', { split }],
        ['no category', { no_category: true }],
      ])('takes %s', (_name, over) => {
        const { expenses, errors } = plan([link('P', 'B', { main, ...over })], {
          ...TWO,
        });
        expect(errors).toEqual([]);
        expect(expenses).toMatchObject([{ expense: over }, {}]);
      });

      it('checks what it takes', () => {
        const over = { main, split, category_id: 'a', name: 'x' };
        expect(
          errorsOf([link('P', 'B', over)], TWO).map(([, field]) => field),
        ).toEqual(['category_id', 'name']);
      });

      it.each([
        ['P', CREATE],
        ['P', SKIP],
        ['D', RESTORE],
      ])('is refused for row %s with %s', (id, action) => {
        expect(errorsOf([decide(id, action, { main })])).toEqual([[0, 'main']]);
      });
    });

    describe('a refused bill', () => {
      const refuse = (
        id: string,
        action: ImportAction,
        refused_bill_id = 'B',
      ): ImportDecisionDto => decide(id, action, { refused_bill_id });
      const setup = { ...TWO, refusable: { B: true, deleted: false } };

      it('goes with its expense', () => {
        const { expenses, errors } = plan([refuse('P', CREATE)], setup);
        expect(errors).toEqual([]);
        expect(expenses).toMatchObject([{ row: P, refusedBillId: 'B' }]);
      });

      it('is forgotten when it is deleted', () => {
        const { expenses, errors } = plan(
          [refuse('P', CREATE, 'deleted')],
          setup,
        );
        expect(errors).toEqual([]);
        expect(expenses[0]?.refusedBillId).toBeUndefined();
      });

      it.each([
        ['with skip', refuse('P', SKIP)],
        ['with restore', refuse('D', RESTORE)],
        ['with link', link('P', 'B', { refused_bill_id: 'B' })],
        ['of another household', refuse('P', CREATE, 'theirs')],
      ])('is refused %s', (_name, decision) => {
        expect(errorsOf([decision], { ...setup, rows: [P, D] })).toEqual([
          [0, 'refused_bill_id'],
        ]);
      });
    });
  });
});
