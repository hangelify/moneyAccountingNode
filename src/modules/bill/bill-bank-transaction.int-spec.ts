import { createHash, randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { defined } from '../../common/testing/defined';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { readBillBankTransaction } from './bill-bank-transaction';
import type { BillBankTransactionDto } from './dto/bill-bank-transaction.dto';

jest.setTimeout(30_000);

type Row = Record<string, unknown>;

const newHash = (): string =>
  createHash('sha256').update(randomUUID()).digest('hex');

// The statement row a bill shows: its own or that of its duplicate (HAN-280).
describe('bill bank transaction (PostgreSQL)', () => {
  let orm: MikroORM;
  const userId = randomUUID();
  const a = randomUUID();
  const b = randomUUID();

  const FULL = {
    operation_date: '2026-06-05',
    booking_date: '2026-06-07',
    account_mask: '1234',
    amount: '-55.69',
    currency: 'MDL',
    original_amount: '-2.80',
    original_currency: 'EUR',
    raw_merchant: 'LINELLA 222',
  };
  const OWN = { linked: false, other_household: null };
  const LINKED = { ...FULL, ...OWN, linked: true };
  const SHOWN = { ...FULL, ...OWN };
  const HIDDEN = {
    ...SHOWN,
    account_mask: null,
    raw_merchant: null,
    other_household: { id: null, name: null },
  };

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

  const addBill = (row: Row = {}): Promise<string> =>
    insert('bills', {
      household_id: a,
      amount: '55.69',
      currency: 'MDL',
      bill_date: '2026-06-05',
      status: 'confirmed',
      source: 'bank',
      ...row,
    });

  const addDuplicate = (original: string, row: Row = {}): Promise<string> =>
    addBill({ status: 'duplicate', duplicate_of_id: original, ...row });

  const addImport = (household_id: string = a): Promise<string> =>
    insert('bank_imports', {
      household_id,
      bank: 'maib',
      format: 'pdf',
      file_sha256: newHash(),
      status: 'confirmed',
      confirmed_at: '2026-12-24T10:00:00Z',
    });

  /** A statement row of household `a`; an import of its own unless given. */
  const addRow = async (row: Row): Promise<string> =>
    insert('bank_transactions', {
      import_id:
        row['import_id'] ??
        (await addImport(row['household_id'] as string | undefined)),
      household_id: a,
      row_index: 0,
      type: 'expense',
      status: 'created',
      ...FULL,
      raw_description: 'P2P IVAN POPESCU',
      balance_after: '99.00',
      fingerprint: newHash(),
      ...row,
    });

  const read = (
    billId: string,
    householdId: string = a,
    readerId?: string,
  ): Promise<BillBankTransactionDto | null> =>
    readBillBankTransaction(
      orm.em.getConnection(),
      householdId,
      billId,
      readerId,
    );

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await insert('users', {
      id: userId,
      first_name: 'Statement',
      email: `statement-${userId}@example.com`,
      password: 'x',
    });
    for (const id of [a, b]) {
      await insert('households', {
        id,
        name: 'Statement',
        created_by: userId,
        currency: 'EUR',
      });
    }
  });

  afterAll(async () => {
    // The rows go with their import.
    await sql('delete from bank_imports where household_id in (?, ?)', [a, b]);
    await sql(
      'delete from bills where household_id in (?, ?) and duplicate_of_id is not null',
      [a, b],
    );
    await sql('delete from bills where household_id in (?, ?)', [a, b]);
    await sql('delete from households where id in (?, ?)', [a, b]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  it('reads the operation of a bank bill', async () => {
    const bill_id = await addBill();
    await addRow({ bill_id });
    expect(await read(bill_id)).toEqual(SHOWN);
  });

  it.each(['photo', 'manual', 'bank'])(
    'reads a %s bill with a linked operation',
    async (source) => {
      const bill_id = await addBill({ source });
      await addRow({ bill_id, status: 'linked' });
      expect(await read(bill_id)).toEqual(LINKED);
    },
  );

  it('keeps missing values null', async () => {
    const missing = {
      booking_date: null,
      account_mask: null,
      original_amount: null,
      original_currency: null,
    };
    const bill_id = await addBill();
    await addRow({ bill_id, ...missing });
    expect(await read(bill_id)).toEqual({ ...SHOWN, ...missing });
  });

  it.each(['bank', 'photo', 'manual'])(
    'shows the operation of a %s duplicate on both bills',
    async (source) => {
      const original = await addBill({ source: 'photo' });
      const duplicate = await addDuplicate(original, { source });
      await addRow({ bill_id: duplicate, status: 'linked' });
      expect(await read(original)).toEqual(LINKED);
      expect(await read(duplicate)).toEqual(LINKED);
    },
  );

  it('answers null without an operation', async () => {
    await addRow({ bill_id: await addBill() });
    expect(await read(await addBill({ source: 'manual' }))).toBeNull();
  });

  it.each(['new', 'already_imported', 'skipped', 'skipped_by_user'])(
    'ignores a %s row',
    async (status) => {
      const bill_id = await addBill();
      await addRow({ bill_id, status });
      expect(await read(bill_id)).toBeNull();
    },
  );

  it('ignores a deleted duplicate', async () => {
    const photo = await addBill({ source: 'photo' });
    const bill_id = await addDuplicate(photo, {
      deleted_at: '2026-06-10T10:00:00Z',
    });
    await addRow({ bill_id });
    expect(await read(photo)).toBeNull();
  });

  it('gives a duplicate nothing from its original', async () => {
    const bank = await addBill();
    const photo = await addDuplicate(bank, { source: 'photo' });
    await addRow({ bill_id: bank });
    expect(await read(photo)).toBeNull();
    expect(await read(bank)).toEqual(SHOWN);
  });

  it('hides the account and the text from another budget', async () => {
    const bill_id = await addBill({ household_id: b });
    await addRow({ bill_id });
    expect(await read(bill_id, b)).toEqual(HIDDEN);
  });

  it('hides them on the original of a moved bank bill too', async () => {
    const photo = await addBill({ household_id: b, source: 'photo' });
    const bill_id = await addDuplicate(photo, { household_id: b });
    await addRow({ bill_id });
    expect(await read(photo, b)).toEqual(HIDDEN);
  });

  describe('of a statement of another budget', () => {
    let bill_id = '';

    beforeEach(async () => {
      bill_id = await addBill({ household_id: b });
      await addRow({ bill_id, status: 'linked' });
    });

    afterEach(async () => {
      await sql('delete from household_members where household_id = ?', [a]);
      await sql('update households set deleted_at = null where id = ?', [a]);
    });

    const join = (): Promise<Row[]> =>
      sql(
        `insert into household_members (household_id, user_id, role)
         values (?, ?, 'member')`,
        [a, userId],
      );

    it('names that budget to its member, but not the account', async () => {
      await join();
      expect(await read(bill_id, b, userId)).toEqual({
        ...HIDDEN,
        linked: true,
        other_household: { id: a, name: 'Statement' },
      });
    });

    it('does not name it to another user', async () => {
      expect(await read(bill_id, b, userId)).toEqual({
        ...HIDDEN,
        linked: true,
      });
    });

    it('does not name a deleted one', async () => {
      await join();
      await sql('update households set deleted_at = now() where id = ?', [a]);
      expect(await read(bill_id, b, userId)).toEqual({
        ...HIDDEN,
        linked: true,
      });
    });

    it('does not name it without a reader', async () => {
      await join();
      expect(await read(bill_id, b)).toEqual({ ...HIDDEN, linked: true });
    });
  });

  it.each(Object.values(BankTransactionType))(
    'gives the text of a %s row only for an expense',
    async (type) => {
      const bill_id = await addBill();
      await addRow({ bill_id, type });
      expect(await read(bill_id)).toEqual({
        ...SHOWN,
        raw_merchant:
          type === BankTransactionType.EXPENSE ? 'LINELLA 222' : null,
      });
    },
  );

  // The expected row goes in last, so insertion order cannot pass these.
  describe('of several operations', () => {
    const amountOf = async (billId: string): Promise<string | undefined> =>
      (await read(billId))?.amount;

    it("prefers the bill's own operation", async () => {
      const bill_id = await addBill();
      await addRow({
        bill_id: await addDuplicate(bill_id),
        operation_date: '2026-06-01',
        amount: '-1.00',
      });
      await addRow({
        bill_id,
        household_id: b,
        operation_date: '2026-06-09',
        amount: '-2.00',
      });
      expect(await amountOf(bill_id)).toBe('-2.00');
    });

    it('then the statement of this budget', async () => {
      const bill_id = await addBill();
      await addRow({
        bill_id,
        household_id: b,
        operation_date: '2026-06-01',
        amount: '-1.00',
      });
      await addRow({ bill_id, operation_date: '2026-06-09', amount: '-2.00' });
      expect(await amountOf(bill_id)).toBe('-2.00');
    });

    it('then the earliest', async () => {
      const bill_id = await addBill();
      await addRow({ bill_id, operation_date: '2026-06-09', amount: '-1.00' });
      await addRow({ bill_id, operation_date: '2026-06-01', amount: '-2.00' });
      expect(await amountOf(bill_id)).toBe('-2.00');
    });

    it('then the first in the statement', async () => {
      const bill_id = await addBill();
      const import_id = await addImport();
      await addRow({ bill_id, import_id, row_index: 5, amount: '-1.00' });
      await addRow({ bill_id, import_id, row_index: 2, amount: '-2.00' });
      expect(await amountOf(bill_id)).toBe('-2.00');
    });
  });

  it('uses the indexes of both lookups', async () => {
    const conn = orm.em.getConnection();
    const execute = jest.spyOn(conn, 'execute');
    let calls: unknown[][];
    try {
      await read(randomUUID());
      calls = [...execute.mock.calls];
    } finally {
      execute.mockRestore();
    }
    expect(calls).toHaveLength(1);
    const [query, params] = defined(calls[0]) as [string, unknown[]];

    // The tables are tiny here: this proves the indexes fit the query.
    const plan = await conn.transactional(async (trx) => {
      await conn.execute('set local enable_seqscan = off', [], 'run', trx);
      return conn.execute<Row[]>(`explain ${query}`, params, 'all', trx);
    });
    const text = plan.map((r) => r['QUERY PLAN']).join('\n');
    expect(text).toContain('bills_duplicate_of_id_index');
    expect(text).toContain('bank_transactions_bill_id_index');
  });
});
