import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import { defined } from '../../common/testing/defined';
import { BankImport } from '../../entities/bank-import.entity';
import { BankTransaction } from '../../entities/bank-transaction.entity';
import { Household } from '../../entities/household.entity';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { BankCode } from '../../types/bank-code.enum';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { Currency } from '../../types/currency.enum';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';
import { fingerprintRows } from './transaction-fingerprint';

type Row = Record<string, unknown>;

interface StatementRow {
  amount: string;
  status?: string;
  bank_tx_id?: string;
  fingerprint?: string;
  operation_date?: string;
}

interface StatementOptions {
  status?: string;
  householdId?: string;
  confirmedAt?: string;
}

const A = { amount: '-10.00' };
const B = { amount: '-20.00' };
const C = { amount: '-30.00' };
const D = { amount: '-40.00' };
const DAY = '2026-10-04';

// Transactions that came with an earlier statement (HAN-67). Each test runs
// in a transaction that is rolled back.
describe('BankTransactionDedupService (PostgreSQL)', () => {
  const service = new BankTransactionDedupService();
  let orm: MikroORM;
  let trx: Awaited<
    ReturnType<ReturnType<MikroORM['em']['getConnection']>['begin']>
  >;
  let householdId = '';
  let otherId = '';

  const sql = (query: string, params: unknown[] = []): Promise<Row[]> =>
    orm.em.getConnection().execute<Row[]>(query, params, 'all', trx);

  /** An entity manager working in the test's transaction. */
  const fork = (): EntityManager => {
    const em = orm.em.fork();
    em.setTransactionContext(trx);
    return em;
  };

  const insert = async (table: string, row: Row): Promise<string> => {
    const values = { id: randomUUID(), ...row };
    const columns = Object.keys(values);
    await sql(
      `insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`,
      Object.values(values),
    );
    return values.id;
  };

  /** Imports a statement; returns the import's id and its rows' ids. */
  const statement = async (
    rows: StatementRow[],
    options: StatementOptions = {},
  ): Promise<{ id: string; rows: string[] }> => {
    const { status = 'pending', confirmedAt = '2026-12-01T10:00:00Z' } =
      options;
    const household_id = options.householdId ?? householdId;
    const id = await insert('bank_imports', {
      household_id,
      bank: 'maib',
      format: 'pdf',
      // One import per file (HAN-68), so each statement is another file.
      file_sha256: createHash('sha256').update(randomUUID()).digest('hex'),
      status,
      error_code: status === 'failed' ? 'parse_failed' : null,
      confirmed_at: status === 'confirmed' ? confirmedAt : null,
    });
    const fingerprints = fingerprintRows(
      BankCode.MAIB,
      rows.map(({ amount }) => ({
        amount,
        operation_date: DAY,
        booking_date: DAY,
        currency: Currency.MDL,
      })),
    );
    const ids: string[] = [];
    for (const [row_index, row] of rows.entries()) {
      ids.push(
        await insert('bank_transactions', {
          import_id: id,
          household_id,
          row_index,
          operation_date: DAY,
          booking_date: DAY,
          currency: 'MDL',
          raw_merchant: 'NEA ODOS AE',
          fingerprint: fingerprints[row_index],
          type: 'expense',
          ...row,
        }),
      );
    }
    return { id, rows: ids };
  };

  const confirmed = (
    rows: StatementRow[],
    options: StatementOptions = {},
  ): Promise<{ id: string; rows: string[] }> =>
    statement(
      rows.map((row) => ({ status: 'created', ...row })),
      { ...options, status: 'confirmed' },
    );

  const mark = (importId: string): Promise<number> =>
    service.markAlreadyImported(fork(), importId);

  /** Status and original of each row, in the order of the statement. */
  const outcome = async (importId: string): Promise<unknown[][]> =>
    (
      await sql(
        `select status, duplicate_of_id from bank_transactions
         where import_id = ? order by row_index`,
        [importId],
      )
    ).map((r) => [r['status'], r['duplicate_of_id']]);

  /** Waits until a search on another connection waits for a row lock. */
  const searchIsBlocked = async (): Promise<void> => {
    for (let attempt = 0; attempt < 200; attempt++) {
      // Outside the test's transaction, which would see one frozen snapshot.
      const rows = await orm.em.getConnection().execute<Row[]>(
        `select 1 from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'
           and query like '%with own as%'`,
      );
      if (rows.length > 0) return;
      await setTimeout(10);
    }
    throw new Error('The search never waited for the row');
  };

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
  });

  afterAll(async () => {
    await orm.close();
  });

  beforeEach(async () => {
    trx = await orm.em.getConnection().begin();
    const userId = await insert('users', {
      first_name: 'Dedup',
      email: `dedup-${randomUUID()}@example.com`,
      password: 'x',
    });
    const household = { name: 'Dedup', created_by: userId, currency: 'MDL' };
    householdId = await insert('households', household);
    otherId = await insert('households', household);
  });

  afterEach(async () => {
    await orm.em.getConnection().rollback(trx);
  });

  it('marks the overlap of two statements', async () => {
    const first = await confirmed([A, B, C]);
    const next = await statement([B, C, D]);

    expect(await mark(next.id)).toBe(2);
    expect(await outcome(next.id)).toEqual([
      ['already_imported', first.rows[1]],
      ['already_imported', first.rows[2]],
      ['new', null],
    ]);
    expect(await outcome(first.id)).toEqual(
      [A, B, C].map(() => ['created', null]),
    );
  });

  it('keeps two identical purchases of a day', async () => {
    const first = await statement([A, A]);
    expect(await mark(first.id)).toBe(0);

    const { rows } = await confirmed([A, A]);
    const next = await statement([A, A, A]);
    expect(await mark(next.id)).toBe(2);
    expect(await outcome(next.id)).toEqual([
      ['already_imported', rows[0]],
      ['already_imported', rows[1]],
      ['new', null],
    ]);
  });

  it.each(['processing', 'pending', 'cancelled', 'failed'])(
    'ignores a statement that is %s',
    async (status) => {
      await statement([A], { status });
      expect(await mark((await statement([A])).id)).toBe(0);
    },
  );

  it('ignores another household', async () => {
    await confirmed([A], { householdId: otherId });
    expect(await mark((await statement([A])).id)).toBe(0);
  });

  it.each([
    ['created', 1],
    ['linked', 1],
    ['skipped', 1],
    ['skipped_by_user', 1],
    ['already_imported', 0],
  ])('an original that is %s marks %i rows', async (status, marked) => {
    await confirmed([{ ...A, status }]);
    expect(await mark((await statement([A])).id)).toBe(marked);
  });

  it('marks a skipped row', async () => {
    const first = await confirmed([{ ...A, status: 'skipped' }]);
    const next = await statement([{ ...A, status: 'skipped' }]);
    expect(await mark(next.id)).toBe(1);
    expect(await outcome(next.id)).toEqual([
      ['already_imported', first.rows[0]],
    ]);
  });

  it('compares bank ids when both rows have one', async () => {
    const first = await confirmed([
      { ...A, bank_tx_id: 'same' },
      { ...B, bank_tx_id: 'old' },
      { ...C, bank_tx_id: 'only-here' },
      D,
    ]);
    const next = await statement([
      { ...A, bank_tx_id: 'same', fingerprint: '0'.repeat(64) },
      { ...B, bank_tx_id: 'new' },
      C,
      { ...D, bank_tx_id: 'only-there' },
    ]);
    expect(await mark(next.id)).toBe(3);
    expect(await outcome(next.id)).toEqual([
      ['already_imported', first.rows[0]],
      ['new', null],
      ['already_imported', first.rows[2]],
      ['already_imported', first.rows[3]],
    ]);
  });

  it('finds a bank id whatever the date', async () => {
    const first = await confirmed([{ ...A, bank_tx_id: 'same' }]);
    const next = await statement([
      { ...A, bank_tx_id: 'same', operation_date: '2026-10-05' },
    ]);
    expect(await mark(next.id)).toBe(1);
    expect(await outcome(next.id)).toEqual([
      ['already_imported', first.rows[0]],
    ]);
  });

  it('prefers the original that became a bill', async () => {
    const bill = await confirmed([A], { confirmedAt: '2026-12-01T10:00:00Z' });
    await confirmed([{ ...A, status: 'skipped_by_user' }], {
      confirmedAt: '2026-12-02T10:00:00Z',
    });
    const next = await statement([A]);
    expect(await mark(next.id)).toBe(1);
    expect(await outcome(next.id)).toEqual([
      ['already_imported', bill.rows[0]],
    ]);
  });

  it('then prefers the original confirmed last', async () => {
    const skipped = [{ ...A, status: 'skipped_by_user' }];
    const last = await confirmed(skipped, {
      confirmedAt: '2026-12-02T10:00:00Z',
    });
    await confirmed(skipped, { confirmedAt: '2026-12-01T10:00:00Z' });
    const next = await statement([A]);
    await mark(next.id);
    expect(await outcome(next.id)).toEqual([
      ['already_imported', last.rows[0]],
    ]);
  });

  it('marks nothing twice', async () => {
    await confirmed([A]);
    const next = await statement([A, B]);
    expect(await mark(next.id)).toBe(1);
    const marked = await outcome(next.id);
    expect(await mark(next.id)).toBe(0);
    expect(await outcome(next.id)).toEqual(marked);
  });

  it('leaves rows that already have an outcome', async () => {
    const rows = [A, B, C];
    await confirmed(rows.map((r) => ({ ...r, status: 'skipped_by_user' })));
    const own = await confirmed([
      { ...A, status: 'created' },
      { ...B, status: 'linked' },
      { ...C, status: 'skipped_by_user' },
    ]);
    expect(await mark(own.id)).toBe(0);
  });

  it('never takes a row for its own original', async () => {
    const own = await confirmed([{ ...A, status: 'skipped' }]);
    expect(await mark(own.id)).toBe(0);
  });

  it('keeps a decision made while it was searching', async () => {
    const conn = orm.em.getConnection();
    await confirmed([A]);
    const next = await statement([A]);
    const [household] = await sql(
      'select created_by from households where id = ?',
      [householdId],
    );
    // Committed, so that a second connection sees it.
    await conn.commit(trx);
    trx = await conn.begin();
    try {
      await sql(
        `update bank_transactions set status = 'skipped_by_user' where import_id = ?`,
        [next.id],
      );
      const marking = service.markAlreadyImported(orm.em.fork(), next.id);
      await searchIsBlocked();
      await conn.commit(trx);
      trx = await conn.begin();

      expect(await marking).toBe(0);
      expect(await outcome(next.id)).toEqual([['skipped_by_user', null]]);
    } finally {
      await sql('delete from households where id in (?, ?)', [
        householdId,
        otherId,
      ]);
      await sql('delete from users where id = ?', [household?.['created_by']]);
      await conn.commit(trx);
      trx = await conn.begin();
    }
  });

  it('refreshes rows the caller has loaded', async () => {
    const first = await confirmed([A]);
    const next = await statement([A, B]);
    const em = fork();
    const rows = await em.find(
      BankTransaction,
      { import: next.id },
      { orderBy: { row_index: 'asc' } },
    );
    expect(await service.markAlreadyImported(em, next.id)).toBe(1);
    expect(rows.map((r) => r.status)).toEqual([
      BankTransactionStatus.ALREADY_IMPORTED,
      BankTransactionStatus.NEW,
    ]);
    expect(rows[0]?.duplicate_of?.id).toBe(first.rows[0]);

    // Nothing stale is written back.
    await em.flush();
    expect(await outcome(next.id)).toEqual([
      ['already_imported', first.rows[0]],
      ['new', null],
    ]);
  });

  it('sees rows that are not flushed yet', async () => {
    const first = await confirmed([A]);
    const next = await statement([]);
    const [original] = await sql(
      'select fingerprint from bank_transactions where id = ?',
      [first.rows[0]],
    );
    const em = fork();
    const row = new BankTransaction();
    row.household = em.getReference(Household, householdId);
    row.import = em.getReference(BankImport, next.id);
    row.row_index = 0;
    row.operation_date = DAY;
    row.amount = A.amount;
    row.currency = Currency.MDL;
    row.raw_merchant = 'NEA ODOS AE';
    row.fingerprint = String(defined(original)['fingerprint']);
    row.type = BankTransactionType.EXPENSE;
    em.persist(row);

    expect(await service.markAlreadyImported(em, next.id)).toBe(1);
    expect(row.status).toBe(BankTransactionStatus.ALREADY_IMPORTED);
  });

  it('finds what was confirmed meanwhile', async () => {
    const first = await statement([A]);
    const next = await statement([A]);
    expect(await mark(next.id)).toBe(0);

    await sql(
      `update bank_imports set status = 'confirmed', confirmed_at = now() where id = ?`,
      [first.id],
    );
    await sql(
      `update bank_transactions set status = 'created' where import_id = ?`,
      [first.id],
    );
    expect(await mark(next.id)).toBe(1);
  });
});
