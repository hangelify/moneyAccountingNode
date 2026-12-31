import { createHash, randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Currency } from '../../types/currency.enum';
import { type BankHit, findBankBills, findReceipts } from './bank-pairs';
import type { BillToMatch } from './bank-bill-match';

jest.setTimeout(30_000);

type Row = Record<string, unknown>;

const newHash = (): string =>
  createHash('sha256').update(randomUUID()).digest('hex');

// The bank expenses a receipt may be the purchase of, and the reverse (HAN-83).
describe('bank pairs (PostgreSQL)', () => {
  let orm: MikroORM;
  const userId = randomUUID();
  const other = randomUUID();
  let household = '';
  let linella = '';

  const sql = (query: string, params: unknown[] = []): Promise<Row[]> =>
    orm.em.getConnection().execute<Row[]>(query, params);

  const insert = async (table: string, row: Row): Promise<string> => {
    const values = { id: randomUUID(), ...row };
    const columns = Object.keys(values);
    await sql(
      `insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`,
      Object.values(values),
    );
    return values.id;
  };

  const addHousehold = (id: string): Promise<string> =>
    insert('households', {
      id,
      name: 'Pairs',
      created_by: userId,
      currency: 'MDL',
    });

  const addMarket = (name: string): Promise<string> =>
    insert('markets', { household_id: household, name });

  const addBill = (row: Row = {}): Promise<string> =>
    insert('bills', {
      household_id: household,
      market_id: linella,
      created_by_user_id: userId,
      amount: '55.69',
      currency: 'MDL',
      bill_date: '2026-06-05',
      status: 'confirmed',
      source: 'photo',
      ...row,
    });

  const addOperation = async (
    bill_id: string,
    row: Row = {},
  ): Promise<void> => {
    const household_id = row['household_id'] ?? household;
    const import_id = await insert('bank_imports', {
      household_id,
      bank: 'maib',
      format: 'pdf',
      file_sha256: newHash(),
      status: 'confirmed',
      confirmed_at: '2026-12-24T10:00:00Z',
    });
    await insert('bank_transactions', {
      import_id,
      household_id,
      row_index: 0,
      operation_date: '2026-06-05',
      booking_date: '2026-06-07',
      amount: '-55.69',
      currency: 'MDL',
      raw_merchant: 'LINELLA 222',
      fingerprint: newHash(),
      type: 'expense',
      status: 'created',
      bill_id,
      ...row,
    });
  };

  /** A bank expense with its operation. */
  const addExpense = async (
    bill: Row = {},
    operation: Row = {},
  ): Promise<string> => {
    const id = await addBill({ source: 'bank', ...bill });
    await addOperation(id, operation);
    return id;
  };

  const photo = (over: Partial<BillToMatch> = {}): BillToMatch => ({
    amount: 55.69,
    currency: Currency.MDL,
    bill_date: '2026-06-05',
    market_id: linella,
    market_name: 'Linella',
    ...over,
  });

  const find = (
    over: Partial<BillToMatch> = {},
    billId?: string,
  ): Promise<BankHit[]> =>
    findBankBills(orm.em, household, photo(over), billId);

  const briefly = (hits: BankHit[]): Row[] =>
    hits.map(({ row, match, untouched }) => ({
      id: row.id,
      level: match.level,
      untouched,
    }));

  const idsOf = (hits: BankHit[]): string[] => hits.map(({ row }) => row.id);

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await insert('users', {
      id: userId,
      first_name: 'Ana',
      email: `pairs-${userId}@example.com`,
      password: 'x',
    });
    await addHousehold(other);
  });

  beforeEach(async () => {
    household = await addHousehold(randomUUID());
    linella = await addMarket('Linella');
  });

  afterAll(async () => {
    const own =
      'household_id in (select id from households where created_by = ?)';
    await sql(`delete from bank_imports where ${own}`, [userId]);
    await sql(`delete from bill_duplicate_dismissals where ${own}`, [userId]);
    await sql(
      `delete from bills where ${own} and duplicate_of_id is not null`,
      [userId],
    );
    await sql(`delete from bills where ${own}`, [userId]);
    await sql(`delete from markets where ${own}`, [userId]);
    await sql('delete from households where created_by = ?', [userId]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  describe('findBankBills', () => {
    it.each([
      ['2026-06-03', false],
      ['2026-06-04', true],
      ['2026-06-05', true],
      ['2026-06-08', true],
      ['2026-06-09', false],
    ])('finds the expense of a purchase: %s', async (bill_date, found) => {
      const id = await addExpense();
      expect(briefly(await find({ bill_date }))).toEqual(
        found ? [{ id, level: 'strong', untouched: true }] : [],
      );
    });

    it('describes the expense', async () => {
      const id = await addExpense();
      expect(await find({ bill_date: '2026-06-04' })).toEqual([
        {
          row: {
            id,
            amount: 55.69,
            currency: 'MDL',
            bill_date: '2026-06-05',
            market_id: linella,
            market_name: 'Linella',
            fiscal_register_id: null,
            fiscal_receipt_number: null,
            purchase_time: null,
            created_at: expect.any(String) as string,
            created_by_name: 'Ana',
            source: 'bank',
          },
          match: {
            level: 'strong',
            reasons: ['same_amount', 'same_market'],
            day_distance: 1,
          },
          untouched: true,
        },
      ]);
    });

    it('counts a fee as the same sum', async () => {
      const id = await addExpense(
        { amount: '5005.00' },
        {
          amount: '-5005.00',
          original_amount: '-5000.00',
          original_currency: 'MDL',
        },
      );
      const sure = [{ id, level: 'strong', untouched: true }];
      expect(briefly(await find({ amount: 5000 }))).toEqual(sure);
      expect(briefly(await find({ amount: 5005 }))).toEqual(sure);
    });

    it('compares a purchase abroad in its currency', async () => {
      const id = await addExpense(
        { amount: '40.70', currency: 'EUR' },
        {
          amount: '-831.16',
          original_amount: '-40.70',
          original_currency: 'EUR',
        },
      );
      expect(
        briefly(await find({ amount: 40.7, currency: Currency.EUR })),
      ).toEqual([{ id, level: 'strong', untouched: true }]);
      expect(await find({ amount: 831.16 })).toEqual([]);
    });

    const nowhere = { market_id: null, market_name: null };
    it.each<[string, Partial<BillToMatch>, string[]]>([
      [
        'another shop',
        { market_id: null, market_name: 'Kaufland' },
        ['same_amount', 'other_market'],
      ],
      ['no shop', nowhere, ['same_amount', 'unknown_market']],
      ['a tip of 10%', { amount: 50.63 }, ['amount_above_bill', 'same_market']],
    ])('doubts %s', async (_name, over, reasons) => {
      await addExpense();
      expect((await find(over)).map(({ match }) => match)).toEqual([
        { level: 'weak', reasons, day_distance: 0 },
      ]);
    });

    it.each<[string, Partial<BillToMatch>]>([
      ['a tip the day after', { amount: 50.63, bill_date: '2026-06-06' }],
      ['a tip over 15%', { amount: 48 }],
      ['more than the debited sum', { amount: 55.7 }],
      ['another currency', { currency: Currency.RON }],
    ])('finds nothing for %s', async (_name, over) => {
      await addExpense();
      expect(await find(over)).toEqual([]);
    });

    it.each<[string, () => Promise<unknown>]>([
      ['deleted', () => addExpense({ deleted_at: '2026-06-10T10:00:00Z' })],
      [
        'a duplicate',
        async () =>
          addExpense({
            status: 'duplicate',
            duplicate_of_id: await addBill({ amount: '1.00' }),
          }),
      ],
      [
        "another household's",
        () =>
          addExpense(
            { household_id: other, market_id: null },
            { household_id: other },
          ),
      ],
      ['without an operation', () => addBill({ source: 'bank' })],
      ['a linked photo', () => addExpense({ source: 'photo' })],
    ])('leaves an expense out: %s', async (_name, prepare) => {
      await prepare();
      expect(await find()).toEqual([]);
    });

    it('leaves out a dismissed pair', async () => {
      const receipt = await addBill();
      const [refused, kept] = [await addExpense(), await addExpense()];
      const [a, b] = [receipt, refused].toSorted();
      await insert('bill_duplicate_dismissals', {
        household_id: household,
        bill_id: a,
        other_bill_id: b,
        dismissed_by_user_id: userId,
      });
      expect(idsOf(await find({}, receipt))).toEqual([kept]);
      expect(await find()).toHaveLength(2);
    });

    it.each<[string, Row, Row | undefined, boolean]>([
      ['its sum', { amount: '56.00' }, undefined, false],
      ['its currency', { currency: 'EUR' }, undefined, false],
      ['a duplicate', {}, {}, false],
      ['a deleted duplicate', {}, { deleted_at: '2026-06-10T10:00:00Z' }, true],
    ])('tells an edited expense: %s', async (_name, bill, copy, untouched) => {
      const id = await addExpense(bill);
      if (copy) {
        await addBill({ status: 'duplicate', duplicate_of_id: id, ...copy });
      }
      expect(briefly(await find())).toEqual([
        { id, level: 'strong', untouched },
      ]);
    });

    it('finds nothing for a bill that has an operation', async () => {
      await addExpense();
      const linked = await addBill();
      await addOperation(linked, { status: 'linked' });
      const original = await addBill();
      await addExpense({ status: 'duplicate', duplicate_of_id: original });

      expect(await find({}, linked)).toEqual([]);
      expect(await find({}, original)).toEqual([]);
      expect(await find({}, await addBill())).toHaveLength(1);
    });

    it('does not read the text of another budget', async () => {
      const kaufland = await addMarket('Kaufland');
      await addExpense({ market_id: kaufland }, { household_id: other });
      const levels = async (over: Partial<BillToMatch>): Promise<string[]> =>
        (await find(over)).map(({ match }) => match.level);

      expect(await levels({ market_id: null })).toEqual(['weak']);
      expect(
        await levels({ market_id: kaufland, market_name: 'Kaufland' }),
      ).toEqual(['strong']);
      expect(
        await levels({ market_id: null, market_name: 'KAUFLAND 12' }),
      ).toEqual(['strong']);
    });

    it('orders them', async () => {
      const dated = (
        operation_date: string,
        row_index: number,
      ): Promise<string> => addExpense({}, { operation_date, row_index });
      const far = await dated('2026-06-04', 0);
      const lower = await dated('2026-06-05', 7);
      const upper = await dated('2026-06-05', 3);
      const later = await dated('2026-06-06', 0);
      expect(idsOf(await find())).toEqual([upper, lower, far, later]);
    });

    it.each([1, 30])('asks once for %i expenses', async (count) => {
      for (let i = 0; i < count; i++) await addExpense();
      const execute = jest.spyOn(orm.em.getConnection(), 'execute');
      try {
        expect(await find()).toHaveLength(count);
        expect(execute).toHaveBeenCalledTimes(1);
      } finally {
        execute.mockRestore();
      }
    });
  });

  describe('findReceipts', () => {
    it('finds free photo and manual bills', async () => {
      const expense = await addExpense();
      const manual = await addBill({
        source: 'manual',
        bill_date: '2026-06-08',
        market_id: null,
        market_name_raw: 'KFC',
      });
      const receipt = await addBill({ bill_date: '2026-06-04' });
      await addOperation(await addBill(), { status: 'linked' });
      await addExpense();
      await addBill({ status: 'draft' });
      await addBill({ amount: '55.70' });
      await addBill({ bill_date: '2026-06-09' });
      const refused = await addBill();
      const [a, b] = [expense, refused].toSorted();
      await insert('bill_duplicate_dismissals', {
        household_id: household,
        bill_id: a,
        other_bill_id: b,
        dismissed_by_user_id: userId,
      });

      const hits = await findReceipts(orm.em, household, expense);

      expect(hits.map(({ row, match }) => [row.id, row.source, match])).toEqual(
        [
          [
            receipt,
            'photo',
            {
              level: 'strong',
              reasons: ['same_amount', 'same_market'],
              day_distance: 1,
            },
          ],
          [
            manual,
            'manual',
            {
              level: 'weak',
              reasons: ['same_amount', 'other_market'],
              day_distance: 3,
            },
          ],
        ],
      );
    });

    it('finds nothing for a bank bill without an operation', async () => {
      await addBill();
      const expense = await addBill({ source: 'bank' });
      expect(await findReceipts(orm.em, household, expense)).toEqual([]);
    });
  });
});
