import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { HttpException, Logger } from '@nestjs/common';
import { DriverException } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { defined } from '../../common/testing/defined';
import { Market } from '../../entities/market.entity';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { BankCode } from '../../types/bank-code.enum';
import { Currency } from '../../types/currency.enum';
import { BankBillService } from '../bill';
import { ExchangeRateService } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import { MarketService } from '../market';
import { BankImportConfirmService } from './bank-import-confirm.service';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';
import {
  ImportAction,
  type ImportDecisionDto,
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

const { CREATE, SKIP, RESTORE } = ImportAction;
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
    const household_id = householdId;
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
  ): Promise<BankImportDto> =>
    service.confirm({ householdId, userId, importId: id, decisions });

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

  /** All that confirming may write. */
  const everything = async (): Promise<unknown> =>
    Promise.all(
      [
        'select * from bank_imports where household_id = ? order by id',
        'select * from bank_transactions where household_id = ? order by id',
        'select * from bills where household_id = ? order by id',
        'select * from markets where household_id = ? order by id',
        'select * from market_names where household_id = ? order by name',
      ].map((query) => sql(query, [householdId])),
    );

  /** Waits until a query on another connection waits for a lock. */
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

  /** Runs `work` in a transaction that commits once somebody waits for it. */
  const inTheWayOf = async <T>(
    work: (run: Sql) => Promise<unknown>,
    action: () => Promise<T>,
  ): Promise<T> => {
    let waiting: Promise<T> | undefined;
    await orm.em.fork().transactional(async (em) => {
      const trx: unknown = em.getTransactionContext();
      await work((query, params = []) =>
        em.getConnection().execute<Row[]>(query, params, 'all', trx),
      );
      waiting = action();
      // A rejection is the caller's, but not before the transaction ends.
      waiting.catch(() => undefined);
      await somebodyWaits();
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
    bills = new BankBillService(
      new MarketService(em.getRepository(Market), em),
      new ExchangeRateService(em, new StubProvider('TEST-CONFIRM')),
    );
    service = new BankImportConfirmService(
      orm.em,
      bills,
      new BankTransactionDedupService(),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const id of [householdId, otherId]) {
      await sql('delete from bank_imports where household_id = ?', [id]);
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
