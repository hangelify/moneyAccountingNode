import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { defined } from '../../common/testing/defined';
import { Bill } from '../../entities/bill.entity';
import { Market } from '../../entities/market.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Currency } from '../../types/currency.enum';
import { ExchangeRateService } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import { MarketService } from '../market';
import { BillCrudService } from './bill-crud.service';
import { BillDuplicatesService } from './bill-duplicates.service';
import type { BillDetailResponseDto } from './dto/bill-detail-response.dto';
import type { ConfirmBillDto } from './dto/confirm-bill.dto';
import { BillConversionService } from './household-conversion';

type Row = Record<string, unknown>;
type Sql = (query: string, params?: unknown[]) => Promise<Row[]>;

jest.setTimeout(30_000);

const DAY = '2026-06-05';
const newHash = (): string =>
  createHash('sha256').update(randomUUID()).digest('hex');

// A photo confirmed after the bank statement (HAN-83). Confirming opens its
// own transactions, so the data is committed and removed after each test.
describe('a photo replaces a bank expense (PostgreSQL)', () => {
  let orm: MikroORM;
  const userId = randomUUID();
  let householdId = '';
  let otherId = '';
  let linella = '';
  let kaufland = '';

  const sql: Sql = (query, params = []) =>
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

  const addBill = async (row: Row = {}): Promise<string> => {
    const id = await insert('bills', {
      household_id: householdId,
      market_id: linella,
      created_by_user_id: userId,
      amount: '55.69',
      currency: 'MDL',
      bill_date: DAY,
      status: 'confirmed',
      source: 'photo',
      ...row,
    });
    await insert('bill_sub_categories', {
      bill_id: id,
      raw_name: 'Read',
      product_count: 1,
      amount: row['amount'] ?? '55.69',
      position: 0,
    });
    return id;
  };

  const addDraft = (row: Row = {}): Promise<string> =>
    addBill({ status: 'draft', market_id: null, ...row });

  const addOperation = async (
    bill_id: string,
    row: Row = {},
  ): Promise<void> => {
    const household_id = row['household_id'] ?? householdId;
    const import_id = await insert('bank_imports', {
      household_id,
      bank: 'maib',
      format: 'pdf',
      file_sha256: newHash(),
      status: 'confirmed',
      confirmed_at: '2026-06-10T10:00:00Z',
    });
    await insert('bank_transactions', {
      import_id,
      household_id,
      row_index: 0,
      operation_date: DAY,
      booking_date: '2026-06-07',
      amount: '-55.69',
      currency: 'MDL',
      raw_merchant: 'LINELLA 222',
      account_mask: '1234',
      fingerprint: newHash(),
      type: 'expense',
      status: 'created',
      bill_id,
      ...row,
    });
  };

  /** A bank expense as an import makes it. */
  const addExpense = async (bill: Row = {}, row: Row = {}): Promise<string> => {
    const id = await addBill({ source: 'bank', ...bill });
    await addOperation(id, row);
    return id;
  };

  const duplicates = (): BillDuplicatesService =>
    new BillDuplicatesService(orm.em.fork());

  const crud = (): BillCrudService => {
    const em = orm.em.fork();
    const rates = new ExchangeRateService(em, new StubProvider('TEST-83'));
    return new BillCrudService(
      em.getRepository(Bill),
      em.getRepository(Market),
      em.getRepository(SubCategory),
      em,
      rates,
      new BillConversionService(em, rates),
      new BillDuplicatesService(em),
      new MarketService(em.getRepository(Market), em),
    );
  };

  const request = (over: Partial<ConfirmBillDto> = {}): ConfirmBillDto => ({
    market_id: linella,
    bill_date: DAY,
    currency: Currency.MDL,
    total_amount: 55.69,
    items: [{ raw_name: 'Bread', product_count: 1, amount: 55.69 }],
    ...over,
  });

  const confirm = (
    id: string,
    over: Partial<ConfirmBillDto> = {},
  ): Promise<BillDetailResponseDto> =>
    crud().confirmBill(id, householdId, userId, request(over));

  const getBill = (id: string): Promise<BillDetailResponseDto> =>
    crud().getBill(id, householdId, userId);

  /** Confirmed, or the bill it is a duplicate of. */
  const stateOf = async (id: string): Promise<unknown> => {
    const [bill] = await sql(
      'select status, duplicate_of_id from bills where id = ?',
      [id],
    );
    const { status, duplicate_of_id } = defined(bill);
    return status === 'duplicate' ? duplicate_of_id : status;
  };

  const bothCount = async (...ids: string[]): Promise<void> => {
    for (const id of ids) expect(await stateOf(id)).toBe('confirmed');
  };

  const suggestedTo = (bill: BillDetailResponseDto): string[] =>
    defined(bill.possible_duplicates).map(({ id }) => id);

  const linesOf = (billId: string): Promise<Row[]> =>
    sql(
      `select id, raw_name, amount, category_id, position
       from bill_sub_categories where bill_id = ? order by position, id`,
      [billId],
    );

  const operationOf = (billId: string): Promise<Row[]> =>
    sql('select * from bank_transactions where bill_id = ?', [billId]);

  const revision = async (): Promise<number> =>
    defined(
      (
        await sql(
          'select revision::int as revision from household_revisions where household_id = ?',
          [householdId],
        )
      )[0],
    )['revision'] as number;

  const dismiss = (a: string, b: string): Promise<void> =>
    duplicates().dismiss(a, householdId, userId, b);

  /** The bills, their lines and shops: all that confirming may write. */
  const everything = (): Promise<Row[][]> =>
    Promise.all([
      sql('select * from bills where household_id = ? order by id', [
        householdId,
      ]),
      sql('select * from markets where household_id = ? order by id', [
        householdId,
      ]),
      sql(
        `select l.* from bill_sub_categories l join bills b on b.id = l.bill_id
         where b.household_id = ? order by l.id`,
        [householdId],
      ),
    ]);

  const inTransaction = (work: (run: Sql) => Promise<void>): Promise<void> =>
    orm.em.fork().transactional((em) => {
      const trx: unknown = em.getTransactionContext();
      return work((query, params = []) =>
        em.getConnection().execute<Row[]>(query, params, 'all', trx),
      );
    });

  /** Waits until this many queries on other connections wait for a lock. */
  const somebodyWaits = async (count = 1): Promise<void> => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const rows = await sql(
        `select 1 from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if (rows.length >= count) return;
      await setTimeout(10);
    }
    throw new Error('Nobody waited for a lock');
  };

  /** Runs `work` in a transaction that commits once `action` waits for it. */
  const inTheWayOf = async <T>(
    work: (run: Sql) => Promise<unknown>,
    action: () => Promise<T>,
  ): Promise<T> => {
    let waiting: Promise<T> | undefined;
    await inTransaction(async (run) => {
      await work(run);
      waiting = action();
      // A rejection is the caller's, but not before the transaction ends.
      waiting.catch(() => undefined);
      await somebodyWaits();
    });
    return defined(waiting);
  };

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await insert('users', {
      id: userId,
      first_name: 'Ana',
      email: `replace-${userId}@example.com`,
      password: 'x',
    });
  });

  beforeEach(async () => {
    const household = { name: 'Photo', created_by: userId, currency: 'MDL' };
    householdId = await insert('households', household);
    otherId = await insert('households', household);
    const household_id = householdId;
    linella = await insert('markets', { household_id, name: 'Linella' });
    kaufland = await insert('markets', { household_id, name: 'Kaufland' });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const both = [householdId, otherId];
    for (const table of [
      'bank_imports',
      'bill_duplicate_dismissals',
      'bills',
      'markets',
    ]) {
      await sql(`delete from ${table} where household_id in (?, ?)`, both);
    }
    await sql('delete from households where id in (?, ?)', both);
  });

  afterAll(async () => {
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  it('replaces the bank expense', async () => {
    const expense = await addExpense();
    const read = async (): Promise<unknown[]> => {
      const [bill] = await sql('select * from bills where id = ?', [expense]);
      return [
        { ...bill, status: '', duplicate_of_id: '', updated_at: '' },
        await linesOf(expense),
        await operationOf(expense),
      ];
    };
    const draft = await addDraft();
    const [before, revisionBefore] = [await read(), await revision()];

    const answer = await confirm(draft);

    expect(await stateOf(draft)).toBe('confirmed');
    expect(await stateOf(expense)).toBe(draft);
    expect(await read()).toEqual(before);
    expect(await revision()).toBe(revisionBefore + 1);
    expect(answer.replaced_bill).toEqual({
      id: expense,
      bill_date: DAY,
      total_amount: 55.69,
      currency: 'MDL',
      market_name: 'Linella',
      created_by_name: 'Ana',
      source: 'bank',
    });
    expect(answer).toMatchObject({
      status: 'confirmed',
      possible_duplicates: [],
      duplicate_of: null,
      bank_transaction: { linked: false, raw_merchant: 'LINELLA 222' },
    });
  });

  it('replaces an expense with a fee', async () => {
    const expense = await addExpense(
      { amount: '5005.00' },
      {
        amount: '-5005.00',
        original_amount: '-5000.00',
        original_currency: 'MDL',
      },
    );
    const draft = await addDraft();
    await confirm(draft, { total_amount: 5000 });
    expect(await stateOf(expense)).toBe(draft);
    expect(
      await sql(
        `select amount from bills
         where household_id = ? and status = 'confirmed'`,
        [householdId],
      ),
    ).toEqual([{ amount: '5000.00' }]);
  });

  it('takes what the user confirmed', async () => {
    const expense = await addExpense();
    const misread = await addDraft({
      amount: '1.00',
      bill_date: '2026-01-01',
      market_name_raw: 'Kaufland',
    });
    await confirm(misread);
    expect(await stateOf(expense)).toBe(misread);
  });

  it('does not take what the photo was read as', async () => {
    const expense = await addExpense();
    const read = await addDraft({ market_name_raw: 'Linella' });
    await confirm(read, { total_amount: 60 });
    await bothCount(expense, read);
  });

  it.each<[string, Row, Partial<ConfirmBillDto>]>([
    ['another shop', {}, { new_market: { name: 'Nr1' }, market_id: undefined }],
    ['no shop', {}, { market_id: undefined }],
    ['a tip', {}, { total_amount: 50.63 }],
    ['an edited sum', { amount: '56.00' }, {}],
  ])('replaces nothing in doubt: %s', async (_name, bill, over) => {
    const expense = await addExpense(bill);
    const draft = await addDraft();
    const answer = await confirm(draft, over);
    await bothCount(expense, draft);
    expect(answer.replaced_bill).toBeNull();
    expect(suggestedTo(answer)).toEqual([expense]);
  });

  it('does not take an expense that has a duplicate', async () => {
    const expense = await addExpense();
    await addBill({
      status: 'duplicate',
      duplicate_of_id: expense,
      amount: '1.00',
    });
    const draft = await addDraft();
    expect(suggestedTo(await confirm(draft))).toEqual([expense]);
    await bothCount(expense, draft);
  });

  it('does not take a dismissed expense', async () => {
    const expense = await addExpense();
    const draft = await addDraft();
    await dismiss(draft, expense);
    expect(suggestedTo(await confirm(draft))).toEqual([]);
    await bothCount(expense, draft);
  });

  it('replaces nothing for a manual bill', async () => {
    const expense = await addExpense();
    const draft = await addDraft({ source: 'manual' });
    expect((await confirm(draft)).replaced_bill).toBeNull();
    const created = await crud().createBill(householdId, userId, {
      market_id: linella,
      bill_date: DAY,
      currency: Currency.MDL,
      total_amount: 55.69,
      items: [],
    });
    expect(created.replaced_bill).toBeNull();
    expect(suggestedTo(created)).toContain(expense);
    await bothCount(expense, draft, created.id);
  });

  const receipt = {
    fiscal_register_id: 'J4030',
    fiscal_receipt_number: '0042',
  };

  it.each<[string, Row]>([
    ['a photo of the same day', {}],
    ['a manual bill of the same day', { source: 'manual' }],
    [
      'the same receipt',
      { ...receipt, amount: '7.00', bill_date: '2026-05-01' },
    ],
  ])(
    'replaces nothing when a counted receipt looks the same: %s',
    async (_name, row) => {
      const [one, two] = [await addExpense(), await addExpense()];
      const counted = await addBill(row);
      const draft = await addDraft();
      const answer = await confirm(draft, receipt);
      expect(answer.replaced_bill).toBeNull();
      await bothCount(one, two, counted, draft);
    },
  );

  it.each<[string, Row, boolean]>([
    [
      'another number of the register',
      { ...receipt, fiscal_receipt_number: '0043' },
      false,
    ],
    ['a dismissed look-alike', {}, true],
    ['an equal sum in another shop', { market_id: 'kaufland' }, false],
    ['a draft', { status: 'draft' }, false],
  ])(
    'is not stopped by another receipt: %s',
    async (_name, row, isDismissed) => {
      const expense = await addExpense();
      const other = await addBill({
        ...row,
        ...(row['market_id'] ? { market_id: kaufland } : {}),
      });
      const draft = await addDraft();
      if (isDismissed) await dismiss(draft, other);
      await confirm(draft, receipt);
      expect(await stateOf(expense)).toBe(draft);
    },
  );

  it('replaces one of two: the nearest day, then the upper row', async () => {
    const before = await addExpense({}, { operation_date: '2026-06-04' });
    const lower = await addExpense({}, { row_index: 5 });
    const upper = await addExpense({}, { row_index: 2 });
    const draft = await addDraft();
    expect((await confirm(draft)).replaced_bill?.id).toBe(upper);
    await bothCount(before, lower);
  });

  it('leaves duplicate_of_id as it was', async () => {
    const [named, sure] = [await addExpense(), await addExpense()];
    const draft = await addDraft();
    const answer = await confirm(draft, { duplicate_of_id: named });
    expect(answer).toMatchObject({
      status: 'duplicate',
      duplicate_of: { id: named, source: 'bank' },
      replaced_bill: null,
    });
    expect(answer.duplicate_of).not.toHaveProperty('reasons');
    expect(await stateOf(draft)).toBe(named);
    await bothCount(named, sure);
  });

  it('replaces nothing later', async () => {
    const expense = await addExpense();
    const edited = await addDraft();
    await confirm(edited, { total_amount: 60 });
    await crud().updateBill(edited, householdId, { total_amount: 55.69 });
    await bothCount(expense, edited);

    const unmarked = await addBill({
      status: 'duplicate',
      duplicate_of_id: edited,
    });
    await duplicates().unmarkDuplicate(unmarked, householdId, userId);
    await bothCount(expense, edited, unmarked);
  });

  it('returns the expense with a delete of the photo', async () => {
    const expense = await addExpense();
    const operation = await operationOf(expense);
    const draft = await addDraft();
    await confirm(draft);
    await crud().softDeleteBill(draft, householdId);
    expect(
      await sql('select status, duplicate_of_id from bills where id = ?', [
        expense,
      ]),
    ).toEqual([{ status: 'confirmed', duplicate_of_id: null }]);
    expect(await operationOf(expense)).toEqual(operation);
  });

  it('hides the statement of another budget', async () => {
    const expense = await addExpense(
      { market_id: kaufland },
      { household_id: otherId, raw_merchant: 'SECRET 1' },
    );
    const draft = await addDraft();
    const answer = await confirm(draft, { market_id: kaufland });
    expect(await stateOf(expense)).toBe(draft);
    expect(answer.bank_transaction).toMatchObject({
      account_mask: null,
      raw_merchant: null,
    });
    expect(JSON.stringify(answer)).not.toContain('SECRET');
  });

  describe('replaced_bill', () => {
    it('is in every answer with one bill', async () => {
      const expense = await addExpense();
      const draft = await addDraft();
      expect((await getBill(draft)).replaced_bill).toBeNull();
      const { replaced_bill } = await confirm(draft);
      expect(replaced_bill?.id).toBe(expense);
      expect((await getBill(draft)).replaced_bill).toEqual(replaced_bill);
      const updated = await crud().updateBill(draft, householdId, {
        description: 'x',
      });
      expect(updated.replaced_bill).toEqual(replaced_bill);
      expect((await getBill(expense)).replaced_bill).toBeNull();
    });

    it('is the first of several, then the next', async () => {
      const original = await addBill();
      const copy = { status: 'duplicate', duplicate_of_id: original };
      const second = await addExpense(copy, { row_index: 4 });
      const first = await addExpense(copy, { row_index: 1 });
      const foreign = await addExpense(copy, { household_id: otherId });
      await addExpense({ ...copy, deleted_at: '2026-06-09T10:00:00Z' });
      await addBill(copy);

      for (const expected of [first, second, foreign]) {
        expect((await getBill(original)).replaced_bill?.id).toBe(expected);
        await duplicates().unmarkDuplicate(expected, householdId, userId);
      }
      expect((await getBill(original)).replaced_bill).toBeNull();
    });

    it('is null for a bank original', async () => {
      const original = await addExpense();
      await addExpense({ status: 'duplicate', duplicate_of_id: original });
      expect((await getBill(original)).replaced_bill).toBeNull();
    });

    it('names an expense marked by hand', async () => {
      const [photo, expense] = [await addBill(), await addExpense()];
      await duplicates().markDuplicate(expense, householdId, photo);
      expect((await getBill(photo)).replaced_bill?.id).toBe(expense);
    });

    it('is not in lists', async () => {
      await addDraft();
      const { data } = await crud().listDrafts(householdId, {});
      expect(data).toHaveLength(1);
      expect(data[0]).not.toHaveProperty('replaced_bill');
    });
  });

  describe('replaces_bill_id', () => {
    it.each<[string, () => Promise<string>]>([
      [
        'of another shop',
        () => addExpense({ market_id: kaufland }, { raw_merchant: 'KFC' }),
      ],
      [
        'with a tip',
        () => addExpense({ amount: '60.00' }, { amount: '-60.00' }),
      ],
      ['with an edited sum', () => addExpense({ amount: '56.00' })],
      [
        'of another sum and date',
        () =>
          addExpense(
            { amount: '7.00', bill_date: '2026-01-01' },
            { amount: '-7.00', operation_date: '2026-01-01' },
          ),
      ],
    ])('replaces the named expense: %s', async (_name, prepare) => {
      const expense = await prepare();
      const draft = await addDraft();
      const answer = await confirm(draft, { replaces_bill_id: expense });
      expect(await stateOf(expense)).toBe(draft);
      expect(answer).toMatchObject({
        status: 'confirmed',
        duplicate_of: null,
        replaced_bill: { id: expense },
      });
    });

    it('replaces an expense of a dismissed pair', async () => {
      const expense = await addExpense();
      const draft = await addDraft();
      await dismiss(draft, expense);
      await confirm(draft, { replaces_bill_id: expense });
      expect(await stateOf(expense)).toBe(draft);
    });

    it('replaces only the named one', async () => {
      const sure = await addExpense();
      const named = await addExpense({ amount: '7.00' }, { amount: '-7.00' });
      const draft = await addDraft();
      await confirm(draft, { replaces_bill_id: named });
      expect(await stateOf(named)).toBe(draft);
      await bothCount(sure, draft);
    });

    it('takes null for no field', async () => {
      const expense = await addExpense();
      const draft = await addDraft();
      await confirm(draft, { replaces_bill_id: null });
      expect(await stateOf(expense)).toBe(draft);
    });

    it('takes its duplicates along', async () => {
      const expense = await addExpense();
      const copy = await addBill({
        status: 'duplicate',
        duplicate_of_id: expense,
      });
      const draft = await addDraft();
      await confirm(draft, { replaces_bill_id: expense });
      expect(await stateOf(expense)).toBe(draft);
      expect(await stateOf(copy)).toBe(draft);
    });

    it.each<[string, () => Promise<string>, unknown]>([
      ['a photo', () => addBill(), BadRequestException],
      [
        'a manual bill',
        () => addBill({ source: 'manual' }),
        BadRequestException,
      ],
      [
        'a bank duplicate',
        async () =>
          addExpense({
            status: 'duplicate',
            duplicate_of_id: await addBill({ amount: '1.00' }),
          }),
        BadRequestException,
      ],
      [
        'an unknown bill',
        () => Promise.resolve(randomUUID()),
        NotFoundException,
      ],
      [
        'a deleted one',
        () => addExpense({ deleted_at: '2026-06-09T10:00:00Z' }),
        NotFoundException,
      ],
      [
        "another budget's",
        () =>
          addExpense(
            { household_id: otherId, market_id: null },
            { household_id: otherId },
          ),
        NotFoundException,
      ],
    ])('refuses %s', async (_name, prepare, error) => {
      const named = await prepare();
      await addExpense();
      const draft = await addDraft();
      const before = await everything();
      await expect(
        confirm(draft, {
          replaces_bill_id: named,
          market_id: undefined,
          new_market: { name: 'Nr1' },
        }),
      ).rejects.toThrow(error as typeof BadRequestException);
      expect(await everything()).toEqual(before);
    });

    it('refuses the draft itself', async () => {
      const draft = await addDraft();
      const before = await everything();
      await expect(confirm(draft, { replaces_bill_id: draft })).rejects.toThrow(
        BadRequestException,
      );
      expect(await everything()).toEqual(before);
    });

    it.each(['the same bill', 'another bill'])(
      'refuses it with duplicate_of_id: %s',
      async (which) => {
        const [one, two] = [await addExpense(), await addExpense()];
        const draft = await addDraft();
        const before = await everything();
        await expect(
          confirm(draft, {
            replaces_bill_id: one,
            duplicate_of_id: which === 'the same bill' ? one : two,
          }),
        ).rejects.toThrow(BadRequestException);
        expect(await everything()).toEqual(before);
      },
    );

    it('answers 409 for a confirmed bill first', async () => {
      const confirmed = await addBill();
      for (const replaces_bill_id of [
        randomUUID(),
        confirmed,
        await addExpense(),
      ]) {
        await expect(confirm(confirmed, { replaces_bill_id })).rejects.toThrow(
          ConflictException,
        );
      }
    });

    it('waits for a delete of the expense', async () => {
      const expense = await addExpense();
      const draft = await addDraft();
      const refused = inTheWayOf(
        (run) =>
          run('update bills set deleted_at = now() where id = ?', [expense]),
        () => confirm(draft, { replaces_bill_id: expense }),
      );
      await expect(refused).rejects.toThrow(NotFoundException);
      expect(await stateOf(draft)).toBe('draft');
    });
  });

  describe('unmark-duplicate', () => {
    const unmark = (id: string): Promise<void> =>
      duplicates().unmarkDuplicate(id, householdId, userId);

    const dismissals = (): Promise<Row[]> =>
      sql(
        `select bill_id, other_bill_id, dismissed_by_user_id
         from bill_duplicate_dismissals where household_id = ?`,
        [householdId],
      );

    const dismissed = (a: string, b: string): Row => {
      const [bill_id, other_bill_id] = a < b ? [a, b] : [b, a];
      return { bill_id, other_bill_id, dismissed_by_user_id: userId };
    };

    it('remembers the refusal', async () => {
      const expense = await addExpense();
      const draft = await addDraft();
      await confirm(draft);

      await unmark(expense);

      await bothCount(expense, draft);
      expect(await dismissals()).toEqual([dismissed(expense, draft)]);
      const [photo, bank] = [await getBill(draft), await getBill(expense)];
      expect(photo).toMatchObject({
        possible_duplicates: [],
        replaced_bill: null,
        bank_transaction: null,
      });
      expect(bank).toMatchObject({
        possible_duplicates: [],
        bank_transaction: { raw_merchant: 'LINELLA 222' },
      });
      expect(await duplicates().suggestions(householdId, {})).toEqual({
        pairs: [],
      });
    });

    it('keeps the other pairs', async () => {
      const expense = await addExpense();
      const first = await addDraft();
      await confirm(first);
      await unmark(expense);

      const bill_date = '2026-06-06';
      const next = await addDraft({ bill_date });
      expect(suggestedTo(await getBill(next))).toEqual([expense]);
      await confirm(next, { bill_date });
      expect(await stateOf(expense)).toBe(next);
      await bothCount(first);
    });

    it('remembers a mark made by hand', async () => {
      const [photo, expense] = [await addBill(), await addExpense()];
      await duplicates().markDuplicate(expense, householdId, photo);
      await unmark(expense);
      expect(await dismissals()).toEqual([dismissed(expense, photo)]);
    });

    it.each<[string, () => Promise<[string, Row]>]>([
      [
        'a photo of a bank expense',
        async () => [await addExpense(), { source: 'photo' }],
      ],
      ['two photos', async () => [await addBill(), { source: 'photo' }]],
      [
        'a bank expense of a manual bill',
        async () => [await addBill({ source: 'manual' }), { source: 'bank' }],
      ],
      [
        'a bank expense of a bank expense',
        async () => [await addExpense(), { source: 'bank' }],
      ],
    ])('remembers nothing else: %s', async (_name, prepare) => {
      const [original, row] = await prepare();
      const copy = await addBill({
        ...row,
        status: 'duplicate',
        duplicate_of_id: original,
      });
      await unmark(copy);
      await bothCount(original, copy);
      expect(await dismissals()).toEqual([]);
    });

    it('is safe to repeat', async () => {
      const expense = await addExpense();
      const draft = await addDraft();
      await confirm(draft);
      await unmark(expense);
      await expect(unmark(expense)).rejects.toThrow(BadRequestException);
      expect(await dismissals()).toHaveLength(1);
    });

    it('waits for the original before the duplicate', async () => {
      const expense = await addExpense();
      const photo = await addBill();
      await duplicates().markDuplicate(expense, householdId, photo);
      let waiting: Promise<void> | undefined;
      await inTransaction(async (run) => {
        await run('select 1 from bills where id = ? for update', [photo]);
        waiting = unmark(expense);
        waiting.catch(() => undefined);
        await somebodyWaits();
        // Not locked yet, so a delete of the original can go on to it.
        await run('select 1 from bills where id = ? for update nowait', [
          expense,
        ]);
      });
      await waiting;
      await bothCount(photo, expense);
    });

    it('tries again after a deadlock', async () => {
      const [photo, expense] = [await addBill(), await addExpense()];
      await duplicates().markDuplicate(expense, householdId, photo);
      let waiting: Promise<void> | undefined;
      await inTransaction(async (run) => {
        await run(`set local deadlock_timeout = '1min'`);
        await run('select 1 from bills where id = ? for update', [expense]);
        waiting = unmark(expense);
        waiting.catch(() => undefined);
        await somebodyWaits();
        await run('select 1 from bills where id = ? for update', [photo]);
      });
      await waiting;
      await bothCount(photo, expense);
      expect(await dismissals()).toHaveLength(1);
    });

    it.each(['the delete', 'the unmark'])(
      'with a delete of the photo at the same time: %s first',
      async (first) => {
        const expense = await addExpense();
        const draft = await addDraft();
        await confirm(draft);
        const remove = (): Promise<void> =>
          crud().softDeleteBill(draft, householdId);
        const actions =
          first === 'the delete'
            ? [remove, () => unmark(expense)]
            : [() => unmark(expense), remove];

        const results: Promise<void>[] = [];
        await inTransaction(async (run) => {
          await run('select 1 from bills where id = ? for update', [draft]);
          for (const act of actions) {
            const running = act();
            running.catch(() => undefined);
            results.push(running);
            await somebodyWaits(results.length);
          }
        });

        const done = await Promise.allSettled(results);
        // Deleted first: the expense counts again already.
        for (const one of done) {
          if (one.status === 'rejected') {
            expect(one.reason).toBeInstanceOf(BadRequestException);
          }
        }
        expect(done[0]?.status).toBe('fulfilled');
        await bothCount(expense);
      },
    );
  });

  describe('at the same time', () => {
    it('two photos of two receipts, one expense', async () => {
      const expense = await addExpense();
      const drafts = [
        await addDraft(),
        await addDraft({ bill_date: '2026-06-06' }),
      ];
      const answers = await Promise.all(
        drafts.map((id, i) =>
          confirm(id, { bill_date: i === 0 ? DAY : '2026-06-06' }),
        ),
      );
      const replaced = answers.map((a) => a.replaced_bill?.id);
      expect(replaced.filter((id) => id === expense)).toHaveLength(1);
      await bothCount(...drafts);
    });

    it('the same confirm twice', async () => {
      const expense = await addExpense();
      const draft = await addDraft();
      const done = await Promise.allSettled([confirm(draft), confirm(draft)]);
      const refused = done.filter((one) => one.status === 'rejected');
      expect(refused).toHaveLength(1);
      expect(refused[0]?.reason).toBeInstanceOf(ConflictException);
      expect(await linesOf(draft)).toHaveLength(1);
      expect(await stateOf(expense)).toBe(draft);
    });

    it.each([
      ['a delete of the expense', 'deleted_at = now()'],
      ['an edit of its sum', 'amount = 56'],
    ])('with %s', async (_name, change) => {
      const expense = await addExpense();
      const draft = await addDraft();
      const answer = await inTheWayOf(
        (run) => run(`update bills set ${change} where id = ?`, [expense]),
        () => confirm(draft),
      );
      expect(answer.replaced_bill).toBeNull();
      await bothCount(expense, draft);
    });

    it('with a delete of the budget', async () => {
      const draft = await addDraft();
      const refused = inTheWayOf(
        (run) =>
          run('update households set deleted_at = now() where id = ?', [
            householdId,
          ]),
        () => confirm(draft),
      );
      await expect(refused).rejects.toThrow(NotFoundException);
      expect(await stateOf(draft)).toBe('draft');
    });

    it('tries again after a deadlock', async () => {
      // Confirming locks the expense and waits for the draft, held here.
      const tail = randomUUID().slice(1);
      const expense = await addExpense({ id: `0${tail}` });
      const draft = await addDraft({ id: `f${tail}` });
      const lock = jest.spyOn(
        BillDuplicatesService.prototype,
        'lockForConfirm',
      );
      let confirming: Promise<BillDetailResponseDto> | undefined;
      await inTransaction(async (run) => {
        // So the confirmation is the one that finds the deadlock and is ended.
        await run(`set local deadlock_timeout = '1min'`);
        await run('select 1 from bills where id = ? for update', [draft]);
        confirming = confirm(draft);
        confirming.catch(() => undefined);
        await somebodyWaits();
        await run('select 1 from bills where id = ? for update', [expense]);
      });
      expect((await defined(confirming)).replaced_bill?.id).toBe(expense);
      expect(lock).toHaveBeenCalledTimes(2);
    });

    const deadlock = Object.assign(new Error('deadlock'), { code: '40P01' });
    const newShop = { market_id: undefined, new_market: { name: 'Nr1' } };

    it('writes once when the last step had to be repeated', async () => {
      jest
        .spyOn(BillDuplicatesService.prototype, 'replaceSureBankBill')
        .mockRejectedValueOnce(deadlock);
      const expense = await addExpense({}, { raw_merchant: 'NR1' });
      const draft = await addDraft();
      const { replaced_bill } = await confirm(draft, newShop);
      expect(replaced_bill?.id).toBe(expense);
      expect(await linesOf(draft)).toMatchObject([{ raw_name: 'Bread' }]);
      expect(
        await sql('select name from markets where household_id = ?', [
          householdId,
        ]),
      ).toHaveLength(3);
    });

    it('changes nothing when it never succeeds', async () => {
      const replace = jest
        .spyOn(BillDuplicatesService.prototype, 'replaceSureBankBill')
        .mockRejectedValue(deadlock);
      const draft = await addDraft();
      const before = await everything();
      await expect(confirm(draft, newShop)).rejects.toBe(deadlock);
      expect(replace).toHaveBeenCalledTimes(3);
      expect(await everything()).toEqual(before);
    });
  });
});
