import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { HttpException, Logger } from '@nestjs/common';
import { DriverException, type EntityManager } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { defined } from '../../common/testing/defined';
import { Market } from '../../entities/market.entity';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { BankBillService, BankLinkService } from '../bill';
import { BillDuplicatesService, BillMoveService } from '../bill/testing';
import { ExchangeRateService } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import { MarketService } from '../market';
import { RetentionService } from '../retention/testing';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';
import { BankUnlinkService } from './bank-unlink.service';

type Row = Record<string, unknown>;
type Sql = (query: string, params?: unknown[]) => Promise<Row[]>;

jest.setTimeout(30_000);

const DAY = '2026-06-05';
const newHash = (): string =>
  createHash('sha256').update(randomUUID()).digest('hex');

// Undoing a link of an operation to a bill (HAN-288). The service opens its
// own transactions, so the data is committed and removed after each test.
describe('BankUnlinkService (PostgreSQL)', () => {
  let orm: MikroORM;
  let service: BankUnlinkService;
  const owner = randomUUID();
  const userId = randomUUID();
  /** The budget of the bill, and one its statement may be of. */
  let householdId = '';
  let otherId = '';
  let food = '';
  let home = '';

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

  const addBill = (row: Row = {}): Promise<string> =>
    insert('bills', {
      household_id: householdId,
      amount: '55.69',
      currency: 'MDL',
      bill_date: DAY,
      status: 'confirmed',
      source: 'photo',
      created_by_user_id: owner,
      ...row,
    });

  const addMarket = (name: string, row: Row = {}): Promise<string> =>
    insert('markets', { household_id: householdId, name, ...row });

  const rule = (category_id: string): Row => ({
    category_id,
    category_source: 'user',
    category_set_at: '2026-06-01',
  });

  const addImport = (row: Row = {}): Promise<string> =>
    insert('bank_imports', {
      household_id: householdId,
      bank: 'maib',
      format: 'pdf',
      file_sha256: newHash(),
      status: 'confirmed',
      confirmed_at: '2026-06-10T10:00:00Z',
      ...row,
    });

  /** A row of a confirmed statement, linked to the bill. */
  const addRow = async (bill_id: string, row: Row = {}): Promise<string> => {
    const household_id = row['household_id'] ?? householdId;
    return insert('bank_transactions', {
      import_id: row['import_id'] ?? (await addImport({ household_id })),
      household_id,
      row_index: 0,
      operation_date: DAY,
      amount: '-55.69',
      currency: 'MDL',
      raw_merchant: 'LINELLA 222',
      raw_description: 'CARD 1234',
      account_mask: '1234',
      fingerprint: newHash(),
      type: 'expense',
      status: 'linked',
      bill_id,
      ...row,
    });
  };

  const unlink = (billId: string): Promise<void> =>
    service.unlink({ householdId, userId, billId });

  const refusalOf = async (action: Promise<unknown>): Promise<Row> => {
    const err: unknown = await action.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).cause).toBeUndefined();
    return (err as HttpException).getResponse() as Row;
  };

  const rowOf = async (id: string): Promise<Row> =>
    defined(
      (
        await sql(
          `select status, bill_id, household_id from bank_transactions
           where id = ?`,
          [id],
        )
      )[0],
    );

  /** The bill the operation is now, with its shop and categories. */
  const billOf = async (rowId: string): Promise<Row> =>
    defined(
      (
        await sql(
          `select b.id, b.household_id, b.source, b.status, b.amount,
                  b.currency, b.bill_date::text, b.created_by_user_id,
                  m.name as market, m.household_id as market_household,
                  (select array_agg(l.category_id) from bill_sub_categories l
                   where l.bill_id = b.id) as categories
           from bank_transactions t
           join bills b on b.id = t.bill_id
           left join markets m on m.id = b.market_id
           where t.id = ?`,
          [rowId],
        )
      )[0],
    );

  const billCount = async (household = householdId): Promise<unknown> =>
    (
      await sql('select count(*)::int as n from bills where household_id = ?', [
        household,
      ])
    )[0]?.['n'];

  const revision = async (household = householdId): Promise<number> =>
    defined(
      (
        await sql(
          'select revision::int as revision from household_revisions where household_id = ?',
          [household],
        )
      )[0],
    )['revision'] as number;

  const dismissals = async (): Promise<unknown[]> =>
    (
      await sql(
        `select household_id, bill_id, other_bill_id, dismissed_by_user_id
         from bill_duplicate_dismissals where household_id in (?, ?)`,
        [householdId, otherId],
      )
    ).map((pair) => ({
      ...pair,
      bills: new Set([pair['bill_id'], pair['other_bill_id']]),
      bill_id: undefined,
      other_bill_id: undefined,
    }));

  const dismissed = (...bills: unknown[]): unknown => ({
    household_id: householdId,
    dismissed_by_user_id: userId,
    bills: new Set(bills),
  });

  /** All that unlinking may write, in both households. */
  const everything = (): Promise<Row[][]> =>
    Promise.all(
      [
        'bank_transactions',
        'bills',
        'markets',
        'market_names',
        'bill_duplicate_dismissals',
      ].map((table) =>
        sql(
          `select * from ${table} t where household_id in (?, ?)
           order by to_jsonb(t)::text`,
          [householdId, otherId],
        ),
      ),
    );

  const inTransaction = <T>(
    work: (em: EntityManager, run: Sql) => Promise<T>,
  ): Promise<T> =>
    orm.em.fork().transactional((em) => {
      const trx: unknown = em.getTransactionContext();
      return work(em, (query, params = []) =>
        em.getConnection().execute<Row[]>(query, params, 'all', trx),
      );
    });

  const somebodyWaits = async (): Promise<void> => {
    for (let attempt = 0; attempt < 500; attempt++) {
      const rows = await sql(
        `select 1 from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if (rows.length > 0) return;
      await setTimeout(10);
    }
    throw new Error('Nobody waited for a lock');
  };

  const retention = (): RetentionService =>
    new RetentionService(
      orm.em,
      {
        refreshTokenDays: 7,
        sessionDays: 30,
        aiAuditRawDays: 30,
        unconfirmedImportDays: 7,
        bankTextDays: 30,
      },
      100,
    );

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    for (const id of [owner, userId]) {
      await insert('users', {
        id,
        first_name: 'Unlink',
        email: `bank-unlink-${id}@example.com`,
        password: 'x',
      });
    }
  });

  beforeEach(async () => {
    const household = { name: 'Bank', created_by: owner, currency: 'MDL' };
    householdId = await insert('households', household);
    otherId = await insert('households', household);
    const household_id = householdId;
    food = await insert('categories', { household_id, name: 'Food' });
    home = await insert('categories', { household_id, name: 'Home' });
    const em = orm.em.fork();
    service = new BankUnlinkService(
      orm.em,
      new BankBillService(
        new MarketService(em.getRepository(Market), em),
        new ExchangeRateService(em, new StubProvider('TEST-UNLINK')),
      ),
      new BankLinkService(new BillDuplicatesService(em)),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const both = [householdId, otherId];
    for (const table of [
      'bank_imports',
      'bill_duplicate_dismissals',
      'bills',
      'markets',
      'household_members',
    ]) {
      await sql(`delete from ${table} where household_id in (?, ?)`, both);
    }
    await sql('delete from households where id in (?, ?)', both);
  });

  afterAll(async () => {
    await sql('delete from users where id in (?, ?)', [owner, userId]);
    await orm.close(true);
  });

  it('makes a separate bank expense', async () => {
    const receipt = await addBill();
    const row = await addRow(receipt);
    const read = async (): Promise<Row> =>
      defined((await sql('select * from bills where id = ?', [receipt]))[0]);
    const [before, revisionBefore] = [await read(), await revision()];

    await unlink(receipt);

    const bill = await billOf(row);
    expect(bill).toEqual({
      id: expect.not.stringMatching(receipt) as string,
      household_id: householdId,
      source: 'bank',
      status: 'confirmed',
      amount: '55.69',
      currency: 'MDL',
      bill_date: DAY,
      created_by_user_id: userId,
      market: 'Linella',
      market_household: householdId,
      categories: [null],
    });
    expect(await rowOf(row)).toMatchObject({ status: 'created' });
    const after = await read();
    expect(after).toEqual({
      ...before,
      updated_at: after['updated_at'],
    });
    expect(after['updated_at']).not.toEqual(before['updated_at']);
    expect(await revision()).toBe(revisionBefore + 1);
  });

  it.each([
    [
      'a fee',
      { amount: '-5005.00', original_amount: '-5000.00' },
      { amount: '5005.00', currency: 'MDL' },
    ],
    [
      'a purchase abroad',
      {
        amount: '-831.16',
        original_amount: '-40.70',
        original_currency: 'EUR',
      },
      { amount: '40.70', currency: 'EUR' },
    ],
  ])('bills %s as confirming does', async (_name, sums, billed) => {
    const receipt = await addBill();
    const row = await addRow(receipt, { original_currency: 'MDL', ...sums });
    await unlink(receipt);
    expect(await billOf(row)).toMatchObject(billed);
  });

  it('keeps the pair apart', async () => {
    const receipt = await addBill({ market_id: await addMarket('Linella') });
    const row = await addRow(receipt);
    await unlink(receipt);
    const { id } = await billOf(row);
    expect(await dismissals()).toEqual([dismissed(id, receipt)]);
    const { pairs } = await new BillDuplicatesService(
      orm.em.fork(),
    ).suggestions(householdId, {});
    expect(pairs).toEqual([]);
  });

  it.each(['original', 'duplicate'])(
    'works from the %s that shows the operation',
    async (from) => {
      const original = await addBill();
      const duplicate = await addBill({
        status: 'duplicate',
        duplicate_of_id: original,
      });
      const row = await addRow(duplicate);

      await unlink(from === 'original' ? original : duplicate);

      const { id } = await billOf(row);
      const pairs = await dismissals();
      expect(pairs).toHaveLength(2);
      expect(pairs).toEqual(
        expect.arrayContaining([
          dismissed(id, original),
          dismissed(id, duplicate),
        ]),
      );
      expect(
        await sql('select status, duplicate_of_id from bills where id = ?', [
          duplicate,
        ]),
      ).toEqual([{ status: 'duplicate', duplicate_of_id: original }]);
    },
  );

  it("takes the bill's own operation first", async () => {
    const original = await addBill();
    const duplicate = await addBill({
      status: 'duplicate',
      duplicate_of_id: original,
    });
    const later = await addRow(duplicate, { operation_date: '2026-06-01' });
    const own = await addRow(original);
    await unlink(original);
    expect(await rowOf(own)).toMatchObject({ status: 'created' });
    expect(await rowOf(later)).toMatchObject({ status: 'linked' });
  });

  it('takes the category the shop remembers now', async () => {
    await addMarket('Linella', rule(home));
    const receipt = await addBill();
    const row = await addRow(receipt, {
      category_id: food,
      category_confidence: '0.8',
    });
    await unlink(receipt);
    expect(await billOf(row)).toMatchObject({ categories: [home] });
  });

  it("falls back on the row's suggestion", async () => {
    const receipt = await addBill();
    const row = await addRow(receipt, {
      category_id: food,
      category_confidence: '0.8',
    });
    await unlink(receipt);
    expect(await billOf(row)).toMatchObject({ categories: [food] });
  });

  it('works after the bank text is cleared', async () => {
    await addMarket('Linella', rule(home));
    const receipt = await addBill();
    const row = await addRow(receipt);
    await retention().scrubBankText(new Date('2027-06-01'));
    expect(
      await sql('select raw_description from bank_transactions where id = ?', [
        row,
      ]),
    ).toEqual([{ raw_description: null }]);

    await unlink(receipt);

    expect(await billOf(row)).toMatchObject({
      market: 'Linella',
      categories: [home],
    });
  });

  it('keeps the name remembered', async () => {
    const marketId = await addMarket('Casa');
    const receipt = await addBill({ market_id: marketId });
    const row = await addRow(receipt, { raw_merchant: 'LINELA 5' });
    await inTransaction(async (em) => {
      const markets = new MarketService(em.getRepository(Market), em);
      await markets.lockNames(em, householdId);
      await markets.moveNames(em, householdId, [
        { marketId, name: 'LINELA 5' },
      ]);
    });
    await unlink(receipt);
    expect(await billOf(row)).toMatchObject({ market: 'Casa' });
  });

  it.each<[string, () => Promise<string>]>([
    ['no operation', () => addBill()],
    [
      'an operation of its own',
      async () => {
        const id = await addBill({ source: 'bank' });
        await addRow(id, { status: 'created' });
        return id;
      },
    ],
    [
      'a bank expense as its duplicate',
      async () => {
        const id = await addBill();
        const bank = await addBill({
          source: 'bank',
          status: 'duplicate',
          duplicate_of_id: id,
        });
        await addRow(bank, { status: 'created' });
        return id;
      },
    ],
    [
      'an operation unlinked before',
      async () => {
        const id = await addBill();
        await addRow(id);
        await unlink(id);
        return id;
      },
    ],
  ])('refuses a bill with %s', async (_name, prepare) => {
    const id = await prepare();
    const before = await everything();
    expect(await refusalOf(unlink(id))).toMatchObject({ statusCode: 400 });
    expect(await everything()).toEqual(before);
  });

  it.each<[string, () => Promise<string>]>([
    ['deleted', () => addBill({ deleted_at: '2026-06-10' })],
    ['foreign', () => addBill({ household_id: otherId })],
  ])('does not find a %s bill', async (_name, prepare) => {
    const id = await prepare();
    const row = await addRow(id);
    expect(await refusalOf(unlink(id))).toMatchObject({ statusCode: 404 });
    expect(await rowOf(row)).toMatchObject({ status: 'linked', bill_id: id });
  });

  it('does not find an unknown bill', async () => {
    expect(await refusalOf(unlink(randomUUID()))).toMatchObject({
      statusCode: 404,
    });
  });

  it('unlinks once when asked twice at once', async () => {
    const receipt = await addBill();
    await addRow(receipt);
    const results = await Promise.allSettled([
      unlink(receipt),
      unlink(receipt),
    ]);
    expect(results.map(({ status }) => status).toSorted()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    const refused = defined(
      results.find((result) => result.status === 'rejected'),
    );
    expect(refused.reason).toMatchObject({ status: 400 });
    expect(await billCount()).toBe(2);
  });

  it('waits for a delete of the bill', async () => {
    const receipt = await addBill();
    await addRow(receipt);
    let waiting: Promise<void> | undefined;
    await inTransaction(async (_em, run) => {
      await run('update bills set deleted_at = now() where id = ?', [receipt]);
      waiting = unlink(receipt);
      waiting.catch(() => undefined);
      await somebodyWaits();
    });
    expect(await refusalOf(defined(waiting))).toMatchObject({
      statusCode: 404,
    });
    expect(await billCount()).toBe(1);
  });

  describe('with a duplicate whose id is lower', () => {
    let original = '';
    let duplicate = '';

    beforeEach(async () => {
      const tail = randomUUID().slice(1);
      original = await addBill({ id: `f${tail}` });
      duplicate = await addBill({
        id: `0${tail}`,
        status: 'duplicate',
        duplicate_of_id: original,
      });
    });

    /** Deletes the original as `softDeleteBill` does, while `id` is unlinked. */
    const unlinkDuringDelete = async (
      id: string,
    ): Promise<() => Promise<void>> => {
      let waiting: Promise<void> | undefined;
      await inTransaction(async (_em, run) => {
        // In a deadlock the delete would be the one to fail.
        await run(`set local deadlock_timeout = '50ms'`);
        await run('update bills set deleted_at = now() where id = ?', [
          original,
        ]);
        waiting = unlink(id);
        waiting.catch(() => undefined);
        await somebodyWaits();
        await run('select 1 from bills where id = ? for update', [duplicate]);
        await run(
          `update bills set status = 'confirmed', duplicate_of_id = null
           where id = ?`,
          [duplicate],
        );
      });
      return () => defined(waiting);
    };

    it('does not find the original after its delete', async () => {
      const row = await addRow(duplicate);
      const unlinking = await unlinkDuringDelete(original);
      expect(await refusalOf(unlinking())).toMatchObject({
        statusCode: 404,
      });
      expect(await rowOf(row)).toMatchObject({
        status: 'linked',
        bill_id: duplicate,
      });
    });

    it('unlinks the duplicate after the delete of its original', async () => {
      const row = await addRow(duplicate);
      const unlinking = await unlinkDuringDelete(duplicate);
      await unlinking();
      const { id } = await billOf(row);
      expect(await dismissals()).toEqual([dismissed(id, duplicate)]);
    });

    it('tries again after a deadlock', async () => {
      const row = await addRow(original);
      let unlinking: Promise<void> | undefined;
      await inTransaction(async (_em, run) => {
        // So unlinking is the one that finds the deadlock and is ended.
        await run(`set local deadlock_timeout = '1min'`);
        await run('select 1 from bills where id = ? for update', [duplicate]);
        unlinking = unlink(original);
        unlinking.catch(() => undefined);
        await somebodyWaits();
        await run('select 1 from bills where id = ? for update', [original]);
      });
      await unlinking;
      expect(await rowOf(row)).toMatchObject({ status: 'created' });
      expect(await billCount()).toBe(3);
    });
  });

  it('keeps the bank text out of the error and the log', async () => {
    const receipt = await addBill();
    await addRow(receipt, { raw_merchant: 'IVAN POPESCU' });
    const log = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
    jest
      .spyOn(BankBillService.prototype, 'create')
      .mockRejectedValue(new DriverException(new Error('IVAN POPESCU')));

    const body = await refusalOf(unlink(receipt));

    expect(body).toMatchObject({ statusCode: 500 });
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([body, log.mock.calls])).not.toContain('POPESCU');
  });

  describe('a bill moved to another budget', () => {
    let receipt = '';
    let row = '';

    beforeEach(async () => {
      // The statement and the bill are of `otherId`; the bill moves here.
      for (const household_id of [householdId, otherId]) {
        await sql(
          `insert into household_members (household_id, user_id, role)
           values (?, ?, 'owner')`,
          [household_id, owner],
        );
      }
      const suggested = await insert('categories', {
        household_id: otherId,
        name: 'Suggested',
      });
      receipt = await addBill({ household_id: otherId });
      row = await addRow(receipt, {
        household_id: otherId,
        category_id: suggested,
        category_confidence: '0.8',
      });
      const em = orm.em.fork();
      await new BillMoveService(
        em,
        new MarketService(em.getRepository(Market), em),
        new ExchangeRateService(em, new StubProvider('TEST-UNLINK')),
      ).move(otherId, owner, {
        bill_ids: [receipt],
        target_household_id: householdId,
      });
    });

    it('makes the expense in the budget of the bill', async () => {
      await unlink(receipt);
      const bill = await billOf(row);
      expect(bill).toMatchObject({
        household_id: householdId,
        market: 'Linella',
        market_household: householdId,
        // The suggestion is a category of the other budget.
        categories: [null],
      });
      expect(await rowOf(row)).toEqual({
        status: 'created',
        bill_id: bill['id'],
        household_id: otherId,
      });
      expect(await dismissals()).toEqual([dismissed(bill['id'], receipt)]);
      expect(await billCount(otherId)).toBe(0);
      expect(
        await sql('select 1 from markets where household_id = ?', [otherId]),
      ).toEqual([]);
    });

    it('takes the category its shop remembers there', async () => {
      await addMarket('Linella', rule(home));
      await unlink(receipt);
      expect(await billOf(row)).toMatchObject({ categories: [home] });
    });

    it('raises the revision of that budget only', async () => {
      const before = [await revision(), await revision(otherId)] as const;
      await unlink(receipt);
      expect([await revision(), await revision(otherId)]).toEqual([
        before[0] + 1,
        before[1],
      ]);
    });

    it("works when the statement's budget is deleted", async () => {
      await sql('update households set deleted_at = now() where id = ?', [
        otherId,
      ]);
      await unlink(receipt);
      expect(await rowOf(row)).toMatchObject({ status: 'created' });
    });

    it('keeps the operation spent in its budget', async () => {
      await unlink(receipt);
      const [found] = await sql(
        'select fingerprint from bank_transactions where id = ?',
        [row],
      );
      const import_id = await addImport({
        household_id: otherId,
        status: 'pending',
        confirmed_at: null,
      });
      const again = await insert('bank_transactions', {
        import_id,
        household_id: otherId,
        row_index: 0,
        operation_date: DAY,
        amount: '-55.69',
        currency: 'MDL',
        raw_merchant: 'LINELLA 222',
        type: 'expense',
        ...defined(found),
      });
      await inTransaction((em) =>
        new BankTransactionDedupService().markAlreadyImported(em, import_id),
      );
      expect(await rowOf(again)).toMatchObject({ status: 'already_imported' });
    });

    it("does not wait for an upload in the statement's budget", async () => {
      await inTransaction(async (_em, run) => {
        await run(
          'select 1 from bank_transactions where id = ? for key share',
          [row],
        );
        await unlink(receipt);
      });
      expect(await rowOf(row)).toMatchObject({ status: 'created' });
    });
  });
});
