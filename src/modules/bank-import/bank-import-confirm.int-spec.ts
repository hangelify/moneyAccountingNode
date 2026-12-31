import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { HttpException, Logger } from '@nestjs/common';
import { DriverException } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { defined } from '../../common/testing/defined';
import { Bill } from '../../entities/bill.entity';
import { Market } from '../../entities/market.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { BankCode } from '../../types/bank-code.enum';
import { Currency } from '../../types/currency.enum';
import { BankBillService, BankLinkService, BillCrudService } from '../bill';
import { BillConversionService, BillDuplicatesService } from '../bill/testing';
import { ExchangeRateService } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import { MarketService } from '../market';
import { RetentionService } from '../retention/testing';
import { BankImportConfirmService } from './bank-import-confirm.service';
import { BankImportService } from './bank-import.service';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';
import { ConfirmPlanner } from './confirm-planner.service';
import { ConfirmWriter } from './confirm-writer.service';
import {
  ImportAction,
  type ImportDecisionDto,
  type ImportShopDto,
  LinkMain,
} from './dto/confirm-bank-import.dto';
import type { BankImportDto } from './dto/bank-import-response.dto';
import { fingerprintRows } from './transaction-fingerprint';

type Row = Record<string, unknown>;
type Sql = (query: string, params?: unknown[]) => Promise<Row[]>;

interface StatementRow extends Row {
  amount: string;
}

interface Statement {
  id: string;
  rows: string[];
}

jest.setTimeout(30_000);

const { CREATE, SKIP, RESTORE, LINK } = ImportAction;
const DAY = '2026-06-05';

const PURCHASE = { amount: '-55.69' };
const OTHER_PURCHASE = { amount: '-20.00', raw_merchant: 'NEA ODOS AE' };
const TRANSFER = {
  amount: '-100.00',
  raw_merchant: 'P2P IVAN',
  type: 'transfer',
  status: 'skipped',
};
const INCOME = {
  amount: '10.00',
  raw_merchant: 'P2P de intrare',
  type: 'income',
  status: 'skipped',
};

// Confirming a statement (HAN-81). The service opens its own transactions, so
// the data is committed and removed after each test.
describe('BankImportConfirmService (PostgreSQL)', () => {
  let orm: MikroORM;
  let bills: BankBillService;
  let markets: MarketService;
  let service: BankImportConfirmService;
  const userId = randomUUID();
  let householdId = '';
  let otherId = '';
  let food = '';
  let home = '';

  const sql: Sql = (query, params = []) =>
    orm.em.getConnection().execute<Row[]>(query, params);

  const insert = async (
    table: string,
    row: Row,
    run: Sql = sql,
  ): Promise<string> => {
    const values = { id: randomUUID(), ...row };
    const columns = Object.keys(values);
    await run(
      `insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`,
      Object.values(values),
    );
    return values.id;
  };

  /** Imports a statement of one day; equal amounts are equal operations. */
  const statement = async (
    rows: StatementRow[],
    { run = sql, ...over }: Row & { run?: Sql } = {},
  ): Promise<Statement> => {
    const household_id = over['household_id'] ?? householdId;
    const id = await insert(
      'bank_imports',
      {
        household_id,
        bank: 'maib',
        format: 'pdf',
        file_sha256: createHash('sha256').update(randomUUID()).digest('hex'),
        status: 'pending',
        confirmed_at:
          over['status'] === 'confirmed' ? '2026-12-01T10:00:00Z' : null,
        created_by_user_id: userId,
        ...over,
      },
      run,
    );
    const fingerprints = fingerprintRows(
      BankCode.MAIB,
      rows.map(({ amount }) => ({
        amount,
        operation_date: DAY,
        currency: Currency.MDL,
      })),
    );
    const ids: string[] = [];
    for (const [row_index, row] of rows.entries()) {
      ids.push(
        await insert(
          'bank_transactions',
          {
            import_id: id,
            household_id,
            row_index,
            operation_date: DAY,
            currency: 'MDL',
            raw_merchant: 'LINELLA 222',
            fingerprint: fingerprints[row_index],
            type: 'expense',
            ...row,
          },
          run,
        ),
      );
    }
    return { id, rows: ids };
  };

  const decide = (
    { rows }: Statement,
    index: number,
    action: ImportAction,
    over: Partial<ImportDecisionDto> = {},
  ): ImportDecisionDto => ({
    transaction_id: defined(rows[index]),
    action,
    ...over,
  });

  const confirm = (
    { id }: Pick<Statement, 'id'>,
    decisions: ImportDecisionDto[] = [],
    shops: ImportShopDto[] = [],
  ): Promise<BankImportDto> =>
    service.confirm({ householdId, userId, importId: id, decisions, shops });

  const refusalOf = async (
    action: Promise<unknown>,
  ): Promise<Record<string, unknown>> => {
    const err: unknown = await action.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).cause).toBeUndefined();
    return (err as HttpException).getResponse() as Record<string, unknown>;
  };

  const rowsOf = ({ id }: Statement): Promise<Row[]> =>
    sql(
      `select status, type, bill_id, duplicate_of_id from bank_transactions
       where import_id = ? order by row_index`,
      [id],
    );

  const billCount = async (): Promise<unknown> =>
    (
      await sql('select count(*)::int as n from bills where household_id = ?', [
        householdId,
      ])
    )[0]?.['n'];

  /** All that confirming may write, in both households. */
  const everything = (): Promise<Row[][]> =>
    Promise.all(
      [
        'bank_imports',
        'bank_transactions',
        'bills',
        'markets',
        'market_names',
      ].map((table) =>
        sql(`select * from ${table} where household_id in (?, ?) order by id`, [
          householdId,
          otherId,
        ]),
      ),
    );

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

  const inTransaction = (work: (run: Sql) => Promise<void>): Promise<void> =>
    orm.em.fork().transactional((em) => {
      const trx: unknown = em.getTransactionContext();
      return work((query, params = []) =>
        em.getConnection().execute<Row[]>(query, params, 'all', trx),
      );
    });

  /** Runs `work` in a transaction that commits once somebody waits for it. */
  const inTheWayOf = async <T>(
    work: (run: Sql) => Promise<unknown>,
    action: () => Promise<T>,
    waiters = 1,
  ): Promise<T> => {
    let waiting: Promise<T> | undefined;
    await inTransaction(async (run) => {
      await work(run);
      waiting = action();
      // A rejection is the caller's, but not before the transaction ends.
      waiting.catch(() => undefined);
      await somebodyWaits(waiters);
    });
    return defined(waiting);
  };

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Confirm', ?, 'x')`,
      [userId, `bank-confirm-${userId}@example.com`],
    );
  });

  beforeEach(async () => {
    const household = { name: 'Bank', created_by: userId, currency: 'MDL' };
    householdId = await insert('households', household);
    otherId = await insert('households', household);
    const household_id = householdId;
    food = await insert('categories', { household_id, name: 'Food' });
    home = await insert('categories', { household_id, name: 'Home' });
    const em = orm.em.fork();
    markets = new MarketService(em.getRepository(Market), em);
    bills = new BankBillService(
      markets,
      new ExchangeRateService(em, new StubProvider('TEST-CONFIRM')),
    );
    const links = new BankLinkService(new BillDuplicatesService(em));
    service = new BankImportConfirmService(
      orm.em,
      bills,
      new ConfirmPlanner(new BankTransactionDedupService(), markets, links),
      new ConfirmWriter(bills, markets, links),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const id of [householdId, otherId]) {
      await sql('delete from bank_imports where household_id = ?', [id]);
      await sql(
        'delete from bill_duplicate_dismissals where household_id = ?',
        [id],
      );
      await sql('delete from bills where household_id = ?', [id]);
      await sql('delete from markets where household_id = ?', [id]);
      await sql('delete from households where id = ?', [id]);
    }
  });

  afterAll(async () => {
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  it('confirms a statement', async () => {
    const june = await statement([PURCHASE, TRANSFER, INCOME]);

    expect(await confirm(june)).toMatchObject({
      id: june.id,
      status: 'confirmed',
      confirmed_at: expect.any(String) as string,
      created_by: { id: userId, first_name: 'Confirm' },
      total: 3,
      counts: { new: 0, created: 1, skipped: 2 },
    });
    const [bill] = await sql('select id from bills where household_id = ?', [
      householdId,
    ]);
    expect(await rowsOf(june)).toMatchObject([
      { status: 'created', bill_id: defined(bill)['id'] },
      { status: 'skipped', bill_id: null },
      { status: 'skipped', bill_id: null },
    ]);
    expect(await billCount()).toBe(1);
  });

  it('applies every kind of decision', async () => {
    const june = await statement([
      PURCHASE,
      TRANSFER,
      { amount: '-3.00' },
      OTHER_PURCHASE,
    ]);
    const { counts } = await confirm(june, [
      decide(june, 0, SKIP),
      decide(june, 1, RESTORE, { name: 'Аренда' }),
      decide(june, 2, CREATE, {
        split: [
          { category_id: food, amount: 1 },
          { category_id: home, amount: 2 },
        ],
      }),
      decide(june, 3, CREATE, { category_id: home }),
    ]);
    expect(counts).toMatchObject({
      new: 0,
      skipped: 0,
      skipped_by_user: 1,
      created: 3,
    });
    expect(await rowsOf(june)).toMatchObject([
      { status: 'skipped_by_user', bill_id: null },
      { status: 'created', type: 'transfer' },
      { status: 'created' },
      { status: 'created' },
    ]);
    expect(
      await sql(
        `select b.amount, b.description, count(l.id)::int as lines
         from bank_transactions t join bills b on b.id = t.bill_id
         join bill_sub_categories l on l.bill_id = b.id
         where t.import_id = ? group by t.row_index, b.id order by t.row_index`,
        [june.id],
      ),
    ).toEqual([
      { amount: '100.00', description: 'Аренда', lines: 1 },
      { amount: '3.00', description: null, lines: 2 },
      { amount: '20.00', description: null, lines: 1 },
    ]);
  });

  it('bills what the account was debited, fee included, in its currency', async () => {
    const june = await statement([
      {
        amount: '-5005.00',
        original_amount: '-5000.00',
        original_currency: 'MDL',
        fee: '5.00',
        raw_merchant: 'ATM',
        type: 'cash_withdrawal',
        status: 'skipped',
      },
      {
        amount: '-831.16',
        original_amount: '-40.70',
        original_currency: 'EUR',
      },
    ]);
    await confirm(june, [
      decide(june, 0, RESTORE, {
        split: [
          { category_id: food, amount: 5000 },
          { category_id: home, amount: 5 },
        ],
      }),
    ]);
    expect(
      await sql(
        `select b.amount, b.currency from bank_transactions t
         join bills b on b.id = t.bill_id
         where t.import_id = ? order by t.row_index`,
        [june.id],
      ),
    ).toEqual([
      { amount: '5005.00', currency: 'MDL' },
      { amount: '40.70', currency: 'EUR' },
    ]);
  });

  it('returns the same result again', async () => {
    const june = await statement([PURCHASE, OTHER_PURCHASE]);
    const first = await confirm(june);
    const again = await confirm(june, [
      decide(june, 0, SKIP),
      { transaction_id: randomUUID(), action: CREATE },
    ]);
    expect(again).toEqual(first);
    expect(await billCount()).toBe(2);
  });

  it('confirms once when asked twice at once', async () => {
    const june = await statement([PURCHASE, OTHER_PURCHASE]);
    const [one, two] = await Promise.all([confirm(june), confirm(june)]);
    expect(one).toEqual(two);
    expect(one.counts.created).toBe(2);
    expect(await billCount()).toBe(2);
  });

  it('writes nothing when a decision is bad', async () => {
    const june = await statement([PURCHASE, OTHER_PURCHASE, { amount: '-3' }]);
    const before = await everything();
    const body = await refusalOf(
      confirm(june, [
        decide(june, 0, CREATE, { category_id: food }),
        { transaction_id: randomUUID(), action: SKIP },
        decide(june, 1, CREATE, { category_id: randomUUID() }),
      ]),
    );
    expect(body).toMatchObject({
      statusCode: 400,
      errors: [
        { index: 1, field: 'transaction_id' },
        { index: 2, field: 'category_id' },
      ],
    });
    expect(await everything()).toEqual(before);
  });

  it.each<[string, string, () => Promise<Partial<ImportDecisionDto>>]>([
    [
      'a category of another household',
      'category_id',
      async () => ({
        category_id: await insert('categories', {
          household_id: otherId,
          name: 'Theirs',
        }),
      }),
    ],
    [
      'a group of another household',
      'group_id',
      async () => ({
        group_id: await insert('category_groups', {
          household_id: otherId,
          name: 'Theirs',
        }),
      }),
    ],
    [
      'a row of another household',
      'transaction_id',
      async () => {
        const { rows } = await statement([OTHER_PURCHASE], {
          household_id: otherId,
        });
        return { transaction_id: rows[0] };
      },
    ],
    [
      'a row of another import',
      'transaction_id',
      async () => {
        const { rows } = await statement([OTHER_PURCHASE]);
        return { transaction_id: rows[0] };
      },
    ],
  ])('refuses %s', async (_name, field, foreign) => {
    const june = await statement([PURCHASE, { amount: '-3.00' }]);
    const decisions = [
      decide(june, 1, CREATE, { category_id: food }),
      decide(june, 0, CREATE, await foreign()),
    ];
    const before = await everything();
    expect(await refusalOf(confirm(june, decisions))).toMatchObject({
      statusCode: 400,
      errors: [{ index: 1, field }],
    });
    expect(await everything()).toEqual(before);
  });

  it('sorts the errors by decision', async () => {
    const june = await statement([PURCHASE]);
    const { errors } = await refusalOf(
      confirm(june, [
        decide(june, 0, CREATE, { category_id: randomUUID() }),
        { transaction_id: randomUUID(), action: SKIP },
      ]),
    );
    expect(errors).toMatchObject([{ index: 0 }, { index: 1 }]);
  });

  it.each([
    { status: 'cancelled' },
    { status: 'failed', bank: null, error_code: 'unsupported_file' },
    { status: 'processing', bank: null },
  ])('does not confirm $status', async (over) => {
    const june = await statement([], over);
    expect(await refusalOf(confirm(june))).toEqual({
      statusCode: 409,
      message: expect.any(String) as string,
      reason: 'not_pending',
      status: over.status,
    });
  });

  it('does not find an import of another household or none', async () => {
    const theirs = await statement([], { household_id: otherId });
    for (const id of [theirs.id, randomUUID()]) {
      expect(await refusalOf(confirm({ id }))).toMatchObject({
        statusCode: 404,
      });
    }
  });

  const deleteHousehold = (run: Sql): Promise<Row[]> =>
    run('update households set deleted_at = now() where id = ?', [householdId]);

  it('refuses a deleted household', async () => {
    const june = await statement([PURCHASE]);
    await deleteHousehold(sql);
    expect(await refusalOf(confirm(june))).toMatchObject({ statusCode: 404 });
    expect(await billCount()).toBe(0);
  });

  it('waits for a delete of the household', async () => {
    const june = await statement([PURCHASE]);
    const body = await refusalOf(
      inTheWayOf(
        async (run) => {
          await run('select 1 from households where id = ? for no key update', [
            householdId,
          ]);
          await deleteHousehold(run);
        },
        () => confirm(june),
      ),
    );
    expect(body).toMatchObject({ statusCode: 404 });
    expect(await billCount()).toBe(0);
  });

  it.each<[string, () => Promise<unknown>, (id: string) => Promise<unknown>]>([
    [
      'the user',
      () => Promise.resolve(),
      (id) => new BankImportService(orm.em).cancel(householdId, id),
    ],
    [
      'the nightly retention',
      () =>
        sql(
          `update bank_imports set created_at = now() - interval '8 days'
           where household_id = ?`,
          [householdId],
        ),
      () =>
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
        ).cancelAbandonedImports(),
    ],
  ])('waits for a cancel by %s', async (_name, prepare, cancel) => {
    const june = await statement([PURCHASE, TRANSFER]);
    await prepare();
    // The cancel locks the import and then waits for its rows, held here;
    // the confirmation comes second and waits for the import.
    let cancelling: Promise<unknown> | undefined;
    const body = await refusalOf(
      inTheWayOf(
        async (run) => {
          await run(
            'select 1 from bank_transactions where import_id = ? for update',
            [june.id],
          );
          cancelling = cancel(june.id);
          cancelling.catch(() => undefined);
          await somebodyWaits();
        },
        () => confirm(june),
        2,
      ),
    );
    await cancelling;

    expect(body).toMatchObject({
      statusCode: 409,
      reason: 'not_pending',
      status: 'cancelled',
    });
    const [imports, ...written] = await everything();
    expect(imports).toMatchObject([
      { id: june.id, status: 'cancelled', confirmed_at: null },
    ]);
    expect(written).toEqual([[], [], [], []]);
  });

  it.each([false, true])(
    'marks what another statement brought meanwhile (explicit create: %s)',
    async (explicit) => {
      const june = await statement([PURCHASE]);
      const july = await statement([PURCHASE, OTHER_PURCHASE]);
      await confirm(june);

      const { counts } = await confirm(
        july,
        explicit ? [decide(july, 0, CREATE)] : [],
      );

      expect(counts).toMatchObject({ already_imported: 1, created: 1 });
      expect(await rowsOf(july)).toMatchObject([
        {
          status: 'already_imported',
          bill_id: null,
          duplicate_of_id: june.rows[0],
        },
        { status: 'created', duplicate_of_id: null },
      ]);
      expect(await billCount()).toBe(2);
    },
  );

  it('retries after losing a race', async () => {
    const june = await statement([PURCHASE, OTHER_PURCHASE]);
    const { counts } = await inTheWayOf(
      async (run) => {
        const bill_id = await insert(
          'bills',
          { household_id: householdId, amount: 55.69, bill_date: DAY },
          run,
        );
        await statement([{ ...PURCHASE, status: 'created', bill_id }], {
          status: 'confirmed',
          run,
        });
      },
      () => confirm(june),
    );
    expect(counts).toMatchObject({ already_imported: 1, created: 1 });
    expect(await billCount()).toBe(2);
  });

  it('restores a purchase whose bill was deleted', async () => {
    const june = await statement([{ ...PURCHASE, status: 'skipped_by_user' }], {
      status: 'confirmed',
    });
    const july = await statement([
      {
        ...PURCHASE,
        status: 'already_imported',
        duplicate_of_id: june.rows[0],
      },
    ]);
    await confirm(july, [decide(july, 0, RESTORE)]);
    expect(await rowsOf(july)).toMatchObject([
      {
        status: 'created',
        bill_id: expect.any(String) as string,
        duplicate_of_id: null,
      },
    ]);
  });

  it('forgets the original of a skipped copy', async () => {
    const june = await statement([{ ...PURCHASE, status: 'created' }], {
      status: 'confirmed',
    });
    const july = await statement([
      {
        ...PURCHASE,
        status: 'already_imported',
        duplicate_of_id: june.rows[0],
      },
    ]);
    await confirm(july, [decide(july, 0, SKIP)]);
    expect(await rowsOf(july)).toMatchObject([
      { status: 'skipped_by_user', duplicate_of_id: null },
    ]);
  });

  it.each<[string, string, boolean, Row]>([
    ['by its original', 'created', false, {}],
    ['by a third import', 'skipped_by_user', true, {}],
    ["by the bank's id", 'skipped_by_user', true, { bank_tx_id: 'TX-1' }],
  ])(
    'does not restore what is a bill already, %s',
    async (_name, original, third, ids) => {
      const june = await statement(
        [{ ...PURCHASE, ...ids, status: original }],
        { status: 'confirmed' },
      );
      if (third) {
        await statement([{ ...PURCHASE, ...ids, status: 'created' }], {
          status: 'confirmed',
        });
      }
      const july = await statement([
        {
          ...PURCHASE,
          ...ids,
          status: 'already_imported',
          duplicate_of_id: june.rows[0],
        },
      ]);
      expect(
        await refusalOf(confirm(july, [decide(july, 0, RESTORE)])),
      ).toMatchObject({
        statusCode: 400,
        errors: [{ index: 0, field: 'action' }],
      });
    },
  );

  /** The shops of the household with the category each remembers. */
  const rules = (): Promise<Row[]> =>
    sql(
      `select name, category_id, category_source from markets
       where household_id = ?`,
      [householdId],
    );

  describe('suggestions of the AI (HAN-79)', () => {
    const suggested = (): StatementRow => ({
      ...PURCHASE,
      category_id: food,
      category_confidence: '0.8',
    });

    it('remembers the suggestions of rows left alone', async () => {
      const june = await statement([suggested()]);
      await confirm(june);
      expect(
        await sql(
          `select l.category_id from bill_sub_categories l
           join bills b on b.id = l.bill_id where b.household_id = ?`,
          [householdId],
        ),
      ).toEqual([{ category_id: food }]);
      expect(await rules()).toEqual([
        { name: 'Linella', category_id: food, category_source: 'ai' },
      ]);
    });

    it('leaves no rule for a skipped row', async () => {
      const june = await statement([suggested()]);
      await confirm(june, [decide(june, 0, SKIP)]);
      expect(await rules()).toEqual([]);
    });

    it('remembers no suggestion refused for a row found again', async () => {
      const other = { amount: '-20.00', raw_merchant: 'LINELLA 35' };
      const june = await statement([suggested()]);
      const july = await statement([suggested(), { ...suggested(), ...other }]);
      // Taken by the first statement too, but not remembered there.
      await confirm(june, [
        decide(june, 0, CREATE, { remember_category: false }),
      ]);
      await confirm(july, [decide(july, 0, CREATE, { no_category: true })]);
      expect(await rowsOf(july)).toMatchObject([
        { status: 'already_imported' },
        { status: 'created' },
      ]);
      expect(await rules()).toEqual([
        { name: 'Linella', category_id: null, category_source: null },
      ]);
    });

    it('leaves no rule for an operation another statement brought', async () => {
      const june = await statement([PURCHASE]);
      const july = await statement([suggested()]);
      await confirm(june);
      await confirm(july);
      expect(await rowsOf(july)).toMatchObject([
        { status: 'already_imported' },
      ]);
      expect(await rules()).toEqual([
        { name: 'Linella', category_id: null, category_source: null },
      ]);
    });
  });

  /** A receipt of PURCHASE that is in the budget already. */
  const addBill = (over: Row = {}): Promise<string> =>
    insert('bills', {
      household_id: householdId,
      market_name_raw: 'Linella',
      amount: '55.69',
      currency: 'MDL',
      bill_date: DAY,
      status: 'confirmed',
      source: 'photo',
      updated_at: '2026-06-06T10:00:00Z',
      ...over,
    });

  /** The household's budget revision. */
  const revision = async (): Promise<number> => {
    const [found] = await sql(
      'select revision::int as revision from household_revisions where household_id = ?',
      [householdId],
    );
    return defined(found)['revision'] as number;
  };

  const link = (
    june: Statement,
    index: number,
    bill_id: string,
    over: Partial<ImportDecisionDto> = {},
  ): ImportDecisionDto => decide(june, index, LINK, { bill_id, ...over });

  describe('links (HAN-288)', () => {
    const [bill, lines, shops] = [
      `select to_jsonb(b) - 'updated_at' as v from bills b where id = ?`,
      'select * from bill_sub_categories where bill_id = ?',
      'select * from markets where household_id = ?',
    ];

    it('links a sure row', async () => {
      const market_id = await insert('markets', {
        household_id: householdId,
        name: 'Linella',
      });
      const receipt = await addBill({ market_id });
      await insert('bill_sub_categories', {
        bill_id: receipt,
        amount: '55.69',
        raw_name: 'Milk',
      });
      const state = async (): Promise<Row[][]> => [
        await sql(bill, [receipt]),
        await sql(lines, [receipt]),
        await sql(shops, [householdId]),
        await sql('select * from market_names where household_id = ?', [
          householdId,
        ]),
      ];
      const june = await statement([
        { ...PURCHASE, category_id: food, category_confidence: '0.8' },
      ]);
      const [before, revisionBefore] = [await state(), await revision()];

      const { counts } = await confirm(june);

      expect(counts).toMatchObject({ new: 0, linked: 1, created: 0 });
      expect(await rowsOf(june)).toMatchObject([
        { status: 'linked', bill_id: receipt, duplicate_of_id: null },
      ]);
      expect(await billCount()).toBe(1);
      expect(await state()).toEqual(before);
      const [{ updated_at } = {}] = await sql(
        `select updated_at > now() - interval '1 minute' as updated_at
         from bills where id = ?`,
        [receipt],
      );
      expect(updated_at).toBe(true);
      expect(await revision()).toBe(revisionBefore + 1);
    });

    it('links nothing doubtful by itself', async () => {
      await addBill({ market_name_raw: 'KFC' });
      const june = await statement([PURCHASE]);
      expect((await confirm(june)).counts).toMatchObject({
        created: 1,
        linked: 0,
      });
      expect(await billCount()).toBe(2);
    });

    it('reports every bad link', async () => {
      const original = await addBill({ amount: '1.00' });
      const taken = await addBill({ amount: '2.00' });
      await statement([{ amount: '-2.00', status: 'linked', bill_id: taken }], {
        status: 'confirmed',
      });
      const bad = [
        await addBill({ deleted_at: '2026-06-07T10:00:00Z' }),
        await addBill({ status: 'duplicate', duplicate_of_id: original }),
        await addBill({ status: 'draft' }),
        await addBill({ household_id: otherId }),
        taken,
        randomUUID(),
      ];
      const june = await statement(
        bad.map((_id, i) => ({ amount: `-${String(i + 10)}.00` })),
      );
      const before = await everything();

      const body = await refusalOf(
        confirm(
          june,
          bad.map((id, i) => link(june, i, id)),
        ),
      );

      expect(body).toMatchObject({
        statusCode: 400,
        errors: bad.map((_id, index) => ({ index, field: 'bill_id' })),
      });
      expect(await everything()).toEqual(before);
    });

    it('links an edited bill', async () => {
      const receipt = await addBill();
      const [june, july] = [
        await statement([PURCHASE]),
        await statement([{ amount: '-9.00' }]),
      ];
      await sql('update bills set amount = 7 where id = ?', [receipt]);

      expect((await confirm(june)).counts.created).toBe(1);
      expect(
        (await confirm(july, [link(july, 0, receipt)])).counts.linked,
      ).toBe(1);
      expect(await billCount()).toBe(2);
    });

    describe.each<[string, (id: string, run: Sql) => Promise<unknown>]>([
      [
        'a delete of the bill',
        (id, run) =>
          run('update bills set deleted_at = now() where id = ?', [id]),
      ],
      [
        'a mark as a duplicate',
        async (id, run) => {
          const original = await insert(
            'bills',
            {
              household_id: householdId,
              amount: '1.00',
              bill_date: DAY,
              source: 'manual',
            },
            run,
          );
          await run(
            `update bills set status = 'duplicate', duplicate_of_id = ?
             where id = ?`,
            [original, id],
          );
        },
      ],
    ])('waits for %s', (_name, spoil) => {
      it('and makes a bill', async () => {
        const receipt = await addBill();
        const june = await statement([PURCHASE]);
        const { counts } = await inTheWayOf(
          (run) => spoil(receipt, run),
          () => confirm(june),
        );
        expect(counts).toMatchObject({ created: 1, linked: 0 });
      });

      it('and refuses the link', async () => {
        const receipt = await addBill();
        const june = await statement([PURCHASE]);
        const body = await refusalOf(
          inTheWayOf(
            (run) => spoil(receipt, run),
            () => confirm(june, [link(june, 0, receipt)]),
          ),
        );
        expect(body).toMatchObject({
          statusCode: 400,
          errors: [{ index: 0, field: 'bill_id' }],
        });
      });
    });

    it('gives a bill to one of two statements', async () => {
      const receipt = await addBill();
      const statements = [
        await statement([PURCHASE]),
        await statement([{ ...PURCHASE, bank_tx_id: 'TX-1' }]),
      ];
      // Other operations of the same sum: only the bill is shared.
      await sql(
        `update bank_transactions set fingerprint = repeat('0', 64)
         where bank_tx_id is not null and household_id = ?`,
        [householdId],
      );
      await Promise.all(statements.map((s) => confirm(s)));

      const rows = (await Promise.all(statements.map(rowsOf))).flat();
      expect(rows.map(({ status }) => status as string).toSorted()).toEqual([
        'created',
        'linked',
      ]);
      expect(rows.find((r) => r['status'] === 'linked')).toMatchObject({
        bill_id: receipt,
      });
    });

    it('changes nothing on a repeat', async () => {
      const receipt = await addBill();
      const june = await statement([PURCHASE, OTHER_PURCHASE]);
      const first = await confirm(june);
      const before = await everything();
      expect(await confirm(june, [link(june, 1, receipt)])).toEqual(first);
      expect(await everything()).toEqual(before);
    });

    it('leaves a row found again alone', async () => {
      const receipt = await addBill({ amount: '7.00' });
      const june = await statement([PURCHASE]);
      const july = await statement([PURCHASE]);
      await confirm(june);
      expect(
        (await confirm(july, [link(july, 0, receipt)])).counts,
      ).toMatchObject({ already_imported: 1, linked: 0 });
    });
  });

  /** The bills of a statement's rows with the market of each. */
  const marketsOf = ({ id }: Statement): Promise<Row[]> =>
    sql(
      `select t.status, m.name from bank_transactions t
       left join bills b on b.id = t.bill_id
       left join markets m on m.id = b.market_id
       where t.import_id = ? order by t.row_index`,
      [id],
    );

  describe('with a photo of the same purchase confirmed meanwhile (HAN-83)', () => {
    const confirmPhoto = async (draft: string): Promise<unknown> => {
      const em = orm.em.fork();
      const rates = new ExchangeRateService(em, new StubProvider('TEST-PHOTO'));
      return new BillCrudService(
        em.getRepository(Bill),
        em.getRepository(Market),
        em.getRepository(SubCategory),
        em,
        rates,
        new BillConversionService(em, rates),
        new BillDuplicatesService(em),
        new MarketService(em.getRepository(Market), em),
      ).confirmBill(draft, householdId, userId, {
        new_market: { name: 'Linella' },
        bill_date: DAY,
        currency: Currency.MDL,
        total_amount: 55.69,
        items: [{ raw_name: 'Bread', product_count: 1, amount: 55.69 }],
      });
    };

    it.each([
      ['the photo', 'linked'],
      ['the statement', 'created'],
    ])('counts it once: %s first', async (first, status) => {
      const draft = await insert('bills', {
        household_id: householdId,
        created_by_user_id: userId,
        amount: '55.69',
        currency: 'MDL',
        bill_date: DAY,
        status: 'draft',
        source: 'photo',
      });
      const june = await statement([PURCHASE]);
      const photo = (): Promise<unknown> => confirmPhoto(draft);
      const bank = (): Promise<unknown> => confirm(june);
      const photoFirst = first === 'the photo';
      const [one, two] = photoFirst ? [photo, bank] : [bank, photo];

      // The first one holds the household and waits for its own row.
      let both: Promise<unknown> | undefined;
      await inTransaction(async (run) => {
        await run(
          `select 1 from ${photoFirst ? 'bills' : 'bank_imports'}
           where id = ? for update`,
          [photoFirst ? draft : june.id],
        );
        const leading = one();
        await somebodyWaits();
        both = Promise.all([leading, two()]);
        both.catch(() => undefined);
        await somebodyWaits(2);
      });
      await defined(both);

      expect(
        await sql(
          `select id from bills
           where household_id = ? and status = 'confirmed'`,
          [householdId],
        ),
      ).toEqual([{ id: draft }]);
      expect(await rowsOf(june)).toMatchObject([{ status }]);
    });
  });

  it('tries again after a deadlock', async () => {
    // Confirming locks `first` and waits for `last`, held here.
    const tail = randomUUID().slice(1);
    const [first, last] = [`0${tail}`, `f${tail}`];
    await addBill({ id: first });
    await addBill({ id: last });
    const june = await statement([PURCHASE]);
    const lockFree = jest.spyOn(BankLinkService.prototype, 'lockFree');

    let confirming: Promise<BankImportDto> | undefined;
    await inTransaction(async (run) => {
      // So the confirmation is the one that finds the deadlock and is ended.
      await run(`set local deadlock_timeout = '1min'`);
      await run('select 1 from bills where id = ? for update', [last]);
      confirming = confirm(june);
      confirming.catch(() => undefined);
      await somebodyWaits();
      await run('select 1 from bills where id = ? for update', [first]);
    });

    expect((await defined(confirming)).counts).toMatchObject({ linked: 1 });
    expect(lockFree).toHaveBeenCalledTimes(2);
  });

  describe('the bank expense as the main one (HAN-288)', () => {
    const main = LinkMain.BANK;
    const fee = (): StatementRow => ({
      amount: '-5005.00',
      original_amount: '-5000.00',
      original_currency: 'MDL',
      category_id: food,
      category_confidence: '0.8',
    });

    /** The bills of the household, the bank's first. */
    const billsOf = (): Promise<Row[]> =>
      sql(
        `select b.id, b.amount, b.source, b.status, b.duplicate_of_id,
                m.name as market
         from bills b left join markets m on m.id = b.market_id
         where b.household_id = ? order by b.source desc, b.amount`,
        [householdId],
      );

    const linesOf = (billId: unknown): Promise<Row[]> =>
      sql(
        `select category_id, amount from bill_sub_categories
         where bill_id = ? order by position`,
        [billId],
      );

    const bankBill = async (june: Statement): Promise<string> =>
      defined((await rowsOf(june))[0])['bill_id'] as string;

    it.each([
      ['a fee', '5000.00', fee],
      ['a tip', '500.00', () => ({ amount: '-550.00' })],
    ])('replaces the receipt with %s', async (_name, amount, bought) => {
      const row = bought();
      const receipt = await addBill({ amount });
      await insert('bill_sub_categories', {
        bill_id: receipt,
        amount,
        raw_name: 'Milk',
      });
      const lines = await linesOf(receipt);
      const june = await statement([row]);

      const { counts } = await confirm(june, [
        link(june, 0, receipt, { main }),
      ]);

      expect(counts).toMatchObject({ created: 1, linked: 0 });
      const bank = await bankBill(june);
      expect(await billsOf()).toEqual([
        {
          id: bank,
          amount: row.amount.slice(1),
          source: 'bank',
          status: 'confirmed',
          duplicate_of_id: null,
          market: 'Linella',
        },
        {
          id: receipt,
          amount,
          source: 'photo',
          status: 'duplicate',
          duplicate_of_id: bank,
          market: null,
        },
      ]);
      expect(await linesOf(receipt)).toEqual(lines);
    });

    it('takes the parts of the request', async () => {
      const receipt = await addBill({ amount: '5000.00' });
      const june = await statement([fee()]);
      await confirm(june, [
        link(june, 0, receipt, {
          main,
          split: [
            { category_id: food, amount: 5000 },
            { category_id: home, amount: 5 },
          ],
        }),
      ]);
      expect(await linesOf(await bankBill(june))).toEqual([
        { category_id: food, amount: '5000.00' },
        { category_id: home, amount: '5.00' },
      ]);
    });

    const addShop = (
      name: string,
      category_id?: string,
      category_source = 'user',
    ): Promise<string> =>
      insert('markets', {
        household_id: householdId,
        name,
        ...(category_id && {
          category_id,
          category_source,
          category_set_at: DAY,
        }),
      });

    /** Confirms `fee` of LINELLA 222 over a receipt from Casa. */
    const replaceIn = async (casa: string): Promise<string> => {
      const receipt = await addBill({ market_id: casa, amount: '5000.00' });
      const june = await statement([fee()]);
      await confirm(june, [link(june, 0, receipt, { main })]);
      const bank = await bankBill(june);
      expect(await billsOf()).toContainEqual(
        expect.objectContaining({ id: bank, market: 'Casa' }),
      );
      return bank;
    };

    it('keeps the category that the shop of the name remembers', async () => {
      const casa = await addShop('Casa', home, 'ai');
      await addShop('Linella', food);
      const before = await rules();
      const bank = await replaceIn(casa);
      expect(await linesOf(bank)).toMatchObject([{ category_id: food }]);
      expect(await rules()).toEqual(before);
    });

    it.each(['leads nowhere', 'leads to another shop', 'leads there'])(
      'makes the suggestion the rule of the shop of the bill when the name %s',
      async (state) => {
        const casa = await addShop('Casa');
        if (state !== 'leads nowhere') {
          const marketId =
            state === 'leads there' ? casa : await addShop('Linella');
          await insert('market_names', {
            household_id: householdId,
            market_id: marketId,
            name: 'LINELLA 222',
            key: 'linella',
            source: 'bank',
          });
        }
        const bank = await replaceIn(casa);
        expect(await linesOf(bank)).toMatchObject([{ category_id: food }]);
        expect(await rules()).toContainEqual({
          name: 'Casa',
          category_id: food,
          category_source: 'ai',
        });
      },
    );

    it.each([
      ['user', 'leads nowhere'],
      ['ai', 'leads nowhere'],
      ['user', 'leads to a shop without a category'],
      ['ai', 'leads to a shop without a category'],
    ])(
      'leaves the %s rule of the shop alone when the name %s',
      async (source, state) => {
        const casa = await addShop('Casa', home, source);
        if (state !== 'leads nowhere') await addShop('Linella');
        const before = await rules();
        const bank = await replaceIn(casa);
        expect(await linesOf(bank)).toMatchObject([{ category_id: food }]);
        expect(await rules()).toEqual(before);
      },
    );

    it('replaces a rule whose category is deleted', async () => {
      const casa = await addShop('Casa', home, 'ai');
      await sql('update categories set deleted_at = now() where id = ?', [
        home,
      ]);
      await replaceIn(casa);
      expect(await rules()).toEqual([
        { name: 'Casa', category_id: food, category_source: 'ai' },
      ]);
    });

    it("takes the bill's own duplicates along", async () => {
      const receipt = await addBill({ amount: '5000.00' });
      const copy = await addBill({
        amount: '1.00',
        status: 'duplicate',
        duplicate_of_id: receipt,
      });
      const june = await statement([fee()]);
      await confirm(june, [link(june, 0, receipt, { main })]);
      const bank = await bankBill(june);
      expect(
        await sql('select duplicate_of_id from bills where id in (?, ?)', [
          receipt,
          copy,
        ]),
      ).toEqual([{ duplicate_of_id: bank }, { duplicate_of_id: bank }]);
    });

    it('is undone by unmark-duplicate', async () => {
      const receipt = await addBill({ amount: '5000.00' });
      const june = await statement([fee()]);
      await confirm(june, [link(june, 0, receipt, { main })]);
      await new BillDuplicatesService(orm.em.fork()).unmarkDuplicate(
        receipt,
        householdId,
        userId,
      );
      expect((await billsOf()).map(({ status }) => status)).toEqual([
        'confirmed',
        'confirmed',
      ]);
    });
  });

  describe('refused bills (HAN-288)', () => {
    const dismissals = (): Promise<Row[]> =>
      sql(
        `select bill_id, other_bill_id, dismissed_by_user_id
         from bill_duplicate_dismissals where household_id = ?`,
        [householdId],
      );

    it('remembers a refused bill', async () => {
      const receipt = await addBill();
      const june = await statement([PURCHASE, OTHER_PURCHASE]);
      await confirm(june, [
        decide(june, 0, CREATE, { refused_bill_id: receipt }),
        decide(june, 1, CREATE),
      ]);
      const [row] = await rowsOf(june);
      const [bill_id, other_bill_id] = [
        receipt,
        defined(row)['bill_id'] as string,
      ].toSorted((a, b) => (a < b ? -1 : 1));
      expect(await dismissals()).toEqual([
        { bill_id, other_bill_id, dismissed_by_user_id: userId },
      ]);
    });

    it('ignores a refused bill deleted meanwhile', async () => {
      const refused_bill_id = await addBill({
        deleted_at: '2026-06-07T10:00:00Z',
      });
      const june = await statement([PURCHASE]);
      await confirm(june, [decide(june, 0, CREATE, { refused_bill_id })]);
      expect(await rowsOf(june)).toMatchObject([{ status: 'created' }]);
      expect(await dismissals()).toEqual([]);
    });

    it('refuses a foreign bill to refuse', async () => {
      const refused_bill_id = await addBill({ household_id: otherId });
      const june = await statement([PURCHASE]);
      const before = await everything();
      expect(
        await refusalOf(
          confirm(june, [decide(june, 0, CREATE, { refused_bill_id })]),
        ),
      ).toMatchObject({
        statusCode: 400,
        errors: [{ index: 0, field: 'refused_bill_id' }],
      });
      expect(await everything()).toEqual(before);
    });
  });

  describe('the shop of a linked bill (HAN-288)', () => {
    const NEA = { amount: '-20.00', raw_merchant: 'NEA ODOS AE' };
    const NEA_AGAIN = { ...NEA, amount: '-21.00' };
    const NEA_JULY = { ...NEA, amount: '-22.00', raw_merchant: 'NEA ODOS 7' };
    let casa = '';
    let receipt = '';

    const addMarket = (name: string): Promise<string> =>
      insert('markets', { household_id: householdId, name });

    const names = (): Promise<Row[]> =>
      sql(
        `select m.name as market, n.name from market_names n
         join markets m on m.id = n.market_id
         where n.household_id = ? order by n.name`,
        [householdId],
      );

    beforeEach(async () => {
      casa = await addMarket('Casa');
      receipt = await addBill({ market_id: casa, amount: '20.00' });
    });

    it('remembers the shop of an explicit link', async () => {
      const june = await statement([NEA, NEA_AGAIN]);
      await confirm(june, [link(june, 0, receipt)]);
      expect(await marketsOf(june)).toEqual([
        { status: 'linked', name: 'Casa' },
        { status: 'created', name: 'Casa' },
      ]);
      expect(await rules()).toHaveLength(1);

      const july = await statement([NEA_JULY]);
      await confirm(july);
      expect(await marketsOf(july)).toEqual([
        { status: 'created', name: 'Casa' },
      ]);
    });

    it.each([
      ['its category', 'user'],
      ['the suggestion when it has none', 'ai'],
    ])(
      'gives the other rows of an unknown shop %s',
      async (_name, category_source) => {
        const own = category_source === 'user';
        if (own) {
          await sql(
            `update markets set category_id = ?, category_source = 'user',
                    category_set_at = now()
             where id = ?`,
            [food, casa],
          );
        }
        const suggested = { category_id: home, category_confidence: '0.8' };
        const june = await statement(
          [NEA, NEA_AGAIN, NEA_JULY].map((row) => ({ ...row, ...suggested })),
        );

        await confirm(june, [link(june, 0, receipt)]);

        const category_id = own ? food : home;
        expect(
          await sql(
            `select m.name, l.category_id from bank_transactions t
             join bills b on b.id = t.bill_id
             join markets m on m.id = b.market_id
             join bill_sub_categories l on l.bill_id = b.id
             where t.import_id = ? and t.status = 'created'`,
            [june.id],
          ),
        ).toEqual([
          { name: 'Casa', category_id },
          { name: 'Casa', category_id },
        ]);
        expect(await rules()).toEqual([
          { name: 'Casa', category_id, category_source },
        ]);
      },
    );

    it('remembers nothing for a link by default', async () => {
      const lockNames = jest.spyOn(markets, 'lockNames');
      const june = await statement([{ ...NEA, raw_merchant: 'CASA 5' }]);
      await confirm(june);
      expect(await rowsOf(june)).toMatchObject([
        { status: 'linked', bill_id: receipt },
      ]);
      expect(await names()).toEqual([]);
      expect(lockNames).not.toHaveBeenCalled();
    });

    it('moves a name for the next statements', async () => {
      const old = await addMarket('Old');
      await insert('market_names', {
        household_id: householdId,
        market_id: old,
        name: 'NEA ODOS AE',
        key: 'nea odos',
        source: 'bank',
      });
      const older = await addBill({ market_id: old, amount: '1.00' });
      const june = await statement([NEA, NEA_AGAIN]);

      await confirm(june, [link(june, 0, receipt)]);

      expect(await marketsOf(june)).toEqual([
        { status: 'linked', name: 'Casa' },
        { status: 'created', name: 'Old' },
      ]);
      expect(
        await sql('select market_id from bills where id = ?', [older]),
      ).toEqual([{ market_id: old }]);
      const july = await statement([NEA_JULY]);
      await confirm(july);
      expect(await marketsOf(july)).toEqual([
        { status: 'created', name: 'Casa' },
      ]);
    });

    it('lets a shops entry win', async () => {
      const metro = await addMarket('Metro');
      const june = await statement([NEA, NEA_AGAIN]);
      await confirm(
        june,
        [link(june, 0, receipt)],
        [{ transaction_id: defined(june.rows[1]), market_id: metro }],
      );
      expect(await names()).toEqual([{ market: 'Metro', name: 'NEA ODOS AE' }]);
    });
  });

  describe('chosen shops (HAN-297)', () => {
    const NEA = { amount: '-20.00', raw_merchant: 'NEA ODOS AE' };
    const NEA_AGAIN = { ...NEA, amount: '-21.00' };
    let casa = '';

    const addMarket = (over: Row = {}): Promise<string> =>
      insert('markets', { household_id: householdId, name: 'Casa', ...over });

    const choose = (
      { rows }: Statement,
      index: number,
      market_id = casa,
    ): ImportShopDto => ({ transaction_id: defined(rows[index]), market_id });

    /** Each bill of a statement: its market and the category of its line. */
    const billed = ({ id }: Statement): Promise<Row[]> =>
      sql(
        `select b.market_id, l.category_id from bank_transactions t
         join bills b on b.id = t.bill_id
         join bill_sub_categories l on l.bill_id = b.id
         where t.import_id = ? order by t.row_index`,
        [id],
      );

    const names = (): Promise<Row[]> =>
      sql(
        `select market_id, name, source from market_names
         where household_id = ? order by name`,
        [householdId],
      );

    const remember = (category: string): Promise<Row[]> =>
      sql(
        `update markets set category_id = ?, category_source = 'user',
                category_set_at = now()
         where id = ?`,
        [category, casa],
      );

    beforeEach(async () => {
      casa = await addMarket();
    });

    it('puts the bills in the chosen shop', async () => {
      const june = await statement([NEA, NEA_AGAIN]);

      await confirm(june, [], [choose(june, 1)]);

      expect(await billed(june)).toMatchObject([
        { market_id: casa },
        { market_id: casa },
      ]);
      expect(await rules()).toMatchObject([{ name: 'Casa' }]);
      expect(await names()).toEqual([
        { market_id: casa, name: 'NEA ODOS AE', source: 'bank' },
      ]);
    });

    it('recognises the shop in the next statement', async () => {
      const june = await statement([NEA]);
      await confirm(june, [], [choose(june, 0)]);
      const july = await statement([
        { ...NEA_AGAIN, raw_merchant: 'NEA ODOS 7' },
      ]);

      await confirm(july);

      expect(await billed(july)).toMatchObject([{ market_id: casa }]);
      expect(await rules()).toHaveLength(1);
    });

    it('links a text of no words', async () => {
      const june = await statement([{ ...NEA, raw_merchant: '***' }]);

      await confirm(june, [], [choose(june, 0)]);

      expect(await billed(june)).toMatchObject([{ market_id: casa }]);
      expect(await rules()).toHaveLength(1);
    });

    it('gives the category of the chosen shop', async () => {
      await remember(food);
      const suggested = { category_id: home, category_confidence: '0.8' };
      const june = await statement([
        { ...NEA, ...suggested },
        { ...NEA_AGAIN, ...suggested },
      ]);

      await confirm(
        june,
        [
          decide(june, 1, CREATE, {
            category_id: home,
            remember_category: false,
          }),
        ],
        [choose(june, 0)],
      );

      expect(await billed(june)).toEqual([
        { market_id: casa, category_id: food },
        { market_id: casa, category_id: home },
      ]);
      expect(await rules()).toEqual([
        { name: 'Casa', category_id: food, category_source: 'user' },
      ]);
    });

    it('keeps the suggestion for a shop without a category', async () => {
      const june = await statement([
        { ...NEA, category_id: home, category_confidence: '0.8' },
      ]);

      await confirm(june, [], [choose(june, 0)]);

      expect(await billed(june)).toEqual([
        { market_id: casa, category_id: home },
      ]);
      expect(await rules()).toEqual([
        { name: 'Casa', category_id: home, category_source: 'ai' },
      ]);
    });

    it('leaves a refused category out', async () => {
      await remember(food);
      const june = await statement([NEA]);

      await confirm(
        june,
        [decide(june, 0, CREATE, { no_category: true })],
        [choose(june, 0)],
      );

      expect(await billed(june)).toEqual([
        { market_id: casa, category_id: null },
      ]);
      expect(await rules()).toMatchObject([
        { category_id: food, category_source: 'user' },
      ]);
    });

    it('remembers nothing when every row is skipped', async () => {
      const june = await statement([NEA]);

      const { status } = await confirm(
        june,
        [decide(june, 0, SKIP)],
        [choose(june, 0)],
      );

      expect(status).toBe('confirmed');
      expect(await names()).toEqual([]);
    });

    it('creates a shop without a choice', async () => {
      await confirm(await statement([NEA]));

      expect(
        (await rules()).map(({ name }) => name as string).toSorted(),
      ).toEqual(['Casa', 'Nea Odos']);
    });

    it('takes a shop that was not suggested', async () => {
      expect(await markets.findSimilar(householdId, ['NEA ODOS AE'])).toEqual(
        new Map(),
      );
      const june = await statement([NEA]);

      await expect(confirm(june, [], [choose(june, 0)])).resolves.toMatchObject(
        { status: 'confirmed' },
      );
    });

    it.each<[string, () => Promise<string>]>([
      [
        'a market of another household',
        () => addMarket({ household_id: otherId }),
      ],
      [
        'a deleted market',
        () => addMarket({ deleted_at: '2026-06-01T00:00:00Z' }),
      ],
      ['no market', () => Promise.resolve(randomUUID())],
    ])('writes nothing for %s', async (_name, market) => {
      const june = await statement([NEA]);
      const choice = choose(june, 0, await market());
      const before = await everything();

      expect(await refusalOf(confirm(june, [], [choice]))).toEqual({
        statusCode: 400,
        message: expect.any(String) as string,
        errors: [
          {
            index: 0,
            field: 'shops.market_id',
            message: expect.any(String) as string,
          },
        ],
      });
      expect(await everything()).toEqual(before);
    });

    it('refuses a name another statement brought', async () => {
      const june = await statement([NEA]);
      await confirm(
        await statement([{ ...NEA_AGAIN, raw_merchant: 'NEA ODOS 7' }]),
      );
      const before = await everything();

      const body = await refusalOf(confirm(june, [], [choose(june, 0)]));

      expect(body).toMatchObject({
        statusCode: 400,
        errors: [{ index: 0, field: 'shops.transaction_id' }],
      });
      expect(JSON.stringify(body)).not.toMatch(/nea odos/i);
      expect(await everything()).toEqual(before);
    });

    // Both previews were open: the second still lists the shops as unknown.
    it('confirms two statements that link the same shops', async () => {
      await remember(food);
      const suggested = { category_id: home, category_confidence: '0.8' };
      const june = await statement([PURCHASE, NEA]);
      const july = await statement([
        {
          ...PURCHASE,
          ...suggested,
          amount: '-3.00',
          raw_merchant: 'LINELLA 35',
        },
        { ...NEA_AGAIN, ...suggested, raw_merchant: 'NEA ODOS 7' },
        { ...NEA, ...suggested, amount: '-4.00', raw_merchant: 'ZARA' },
      ]);
      await confirm(june, [], [choose(june, 0), choose(june, 1)]);

      await confirm(
        july,
        [decide(july, 1, SKIP)],
        [0, 1, 2].map((i) => choose(july, i)),
      );

      expect(await billed(july)).toEqual([
        { market_id: casa, category_id: food },
        { market_id: casa, category_id: food },
      ]);
      expect(await rules()).toEqual([
        { name: 'Casa', category_id: food, category_source: 'user' },
      ]);
      expect((await names()).map(({ name }) => name)).toEqual([
        'LINELLA 222',
        'LINELLA 35',
        'NEA ODOS AE',
        'ZARA',
      ]);
    });

    it('reports decisions and shops together', async () => {
      const june = await statement([PURCHASE, NEA]);
      const { errors } = await refusalOf(
        confirm(
          june,
          [
            decide(june, 1, CREATE),
            decide(june, 0, CREATE, { category_id: randomUUID() }),
          ],
          [choose(june, 1, randomUUID())],
        ),
      );
      expect(errors).toMatchObject([
        { index: 1, field: 'category_id' },
        { index: 0, field: 'shops.market_id' },
      ]);
    });

    it('waits for a delete of the chosen shop', async () => {
      const june = await statement([NEA]);

      const body = await refusalOf(
        inTheWayOf(
          async (run) => {
            await run(
              `select pg_advisory_xact_lock(hashtext('household-market-names:' || ?))`,
              [householdId],
            );
            await run('update markets set deleted_at = now() where id = ?', [
              casa,
            ]);
          },
          () => confirm(june, [], [choose(june, 0)]),
        ),
      );

      expect(body).toMatchObject({
        statusCode: 400,
        errors: [{ index: 0, field: 'shops.market_id' }],
      });
      expect(await billCount()).toBe(0);
    });

    it('ignores the choices of a repeat', async () => {
      const other = await addMarket({ name: 'Other' });
      const june = await statement([NEA]);
      const first = await confirm(june, [], [choose(june, 0)]);
      const before = await everything();

      expect(
        await confirm(
          june,
          [],
          [choose(june, 0, other), choose(june, 0, randomUUID())],
        ),
      ).toEqual(first);
      expect(await everything()).toEqual(before);
    });

    it('records any number of names at once', async () => {
      const linkNames = jest.spyOn(markets, 'linkNames');
      const june = await statement([
        NEA,
        PURCHASE,
        { ...PURCHASE, amount: '-3', raw_merchant: 'ZARA' },
      ]);

      await confirm(
        june,
        [],
        [0, 1, 2].map((i) => choose(june, i)),
      );

      expect(linkNames).toHaveBeenCalledTimes(1);
      expect(await names()).toHaveLength(3);
    });

    it('does not hold the names without a choice', async () => {
      const linkNames = jest.spyOn(markets, 'linkNames');
      const lockNames = jest.spyOn(markets, 'lockNames');

      await confirm(await statement([NEA]));

      expect(linkNames).not.toHaveBeenCalled();
      expect(lockNames).not.toHaveBeenCalled();
    });
  });

  it('does not wait for rates', async () => {
    const saveRates = jest
      .spyOn(bills, 'saveRates')
      .mockReturnValue(new Promise<void>(() => undefined));
    const june = await statement([PURCHASE]);
    await expect(confirm(june)).resolves.toMatchObject({ status: 'confirmed' });
    expect(saveRates).toHaveBeenCalledWith('MDL', [
      expect.objectContaining({ bill_date: DAY, currency: 'MDL' }),
    ]);
  });

  it("keeps the bank's text out of logs", async () => {
    const logged = (['log', 'warn', 'error', 'debug'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockReturnValue(),
    );
    jest
      .spyOn(bills, 'create')
      .mockRejectedValue(new DriverException(new Error('P2P IVAN')));
    const june = await statement([PURCHASE]);

    const body = await refusalOf(confirm(june));

    expect(body).toMatchObject({ statusCode: 500 });
    expect(JSON.stringify(body)).not.toContain('IVAN');
    const lines = JSON.stringify(logged.flatMap(({ mock }) => mock.calls));
    expect(lines).toContain('DriverException');
    expect(lines).not.toContain('IVAN');
    expect(
      await sql('select status from bank_imports where id = ?', [june.id]),
    ).toEqual([{ status: 'pending' }]);
  });
});
