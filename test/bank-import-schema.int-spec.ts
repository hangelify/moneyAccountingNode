import { createHash, randomUUID } from 'node:crypto';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../src/mikro-orm.config';
import { BankImport } from '../src/entities/bank-import.entity';
import { BankTransaction } from '../src/entities/bank-transaction.entity';
import { Household } from '../src/entities/household.entity';
import { Migration20261224120000_AddBankImports } from '../src/migrations/Migration20261224120000_AddBankImports';
import { Migration20261224150000_AddBankTransactionDuplicateOf } from '../src/migrations/Migration20261224150000_AddBankTransactionDuplicateOf';
import { Migration20261224150001_ValidateBankTransactionDuplicateOfFk } from '../src/migrations/Migration20261224150001_ValidateBankTransactionDuplicateOfFk';
import { Migration20261224150002_AddBankTransactionUniqueIndexes } from '../src/migrations/Migration20261224150002_AddBankTransactionUniqueIndexes';
import { Migration20261224160000_AddBankImportFileUnique } from '../src/migrations/Migration20261224160000_AddBankImportFileUnique';
import { Migration20261228140000_AddBankImportWarnings } from '../src/migrations/Migration20261228140000_AddBankImportWarnings';
import { Migration20261228140001_ValidateBankImportBankCheck } from '../src/migrations/Migration20261228140001_ValidateBankImportBankCheck';
import { Migration20261230120000_AddBankTransactionCategory } from '../src/migrations/Migration20261230120000_AddBankTransactionCategory';
import { Migration20261230120001_ValidateBankTransactionCategory } from '../src/migrations/Migration20261230120001_ValidateBankTransactionCategory';
import { BankCode } from '../src/types/bank-code.enum';
import { BankImportStatus } from '../src/types/bank-import-status.enum';
import { BankStatementFormat } from '../src/types/bank-statement-format.enum';
import { BankTransactionStatus } from '../src/types/bank-transaction-status.enum';
import { BankTransactionType } from '../src/types/bank-transaction-type.enum';
import { Currency } from '../src/types/currency.enum';

type Row = Record<string, unknown>;

const SHA = 'a'.repeat(64);

type MigrationClass = new (
  ...args: ConstructorParameters<typeof Migration20261224120000_AddBankImports>
) => {
  up: () => void;
  down: () => void;
  getQueries: () => unknown[];
};

// Bank statement imports and their transactions (HAN-66). Each test runs in
// a transaction that is rolled back, migrations included.
describe('bank import schema (PostgreSQL)', () => {
  let orm: MikroORM;
  let trx: Awaited<
    ReturnType<ReturnType<MikroORM['em']['getConnection']>['begin']>
  >;
  let householdId = '';
  let otherId = '';
  let billId = '';

  const conn = (): ReturnType<MikroORM['em']['getConnection']> =>
    orm.em.getConnection();
  const sql = (query: string, params: unknown[] = []): Promise<Row[]> =>
    conn().execute<Row[]>(query, params, 'all', trx);

  /** An entity manager working in the test's transaction. */
  const fork = (): EntityManager => {
    const em = orm.em.fork();
    em.setTransactionContext(trx);
    return em;
  };

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
  });

  afterAll(async () => {
    await orm.close();
  });

  beforeEach(async () => {
    trx = await conn().begin();
    const userId = randomUUID();
    householdId = randomUUID();
    otherId = randomUUID();
    billId = randomUUID();
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'BI', ?, 'x')`,
      [userId, `bank-import-${userId}@example.com`],
    );
    for (const id of [householdId, otherId]) {
      await sql(
        `insert into households (id, name, created_by, currency) values (?, 'BI', ?, 'MDL')`,
        [id, userId],
      );
    }
    await sql(
      `insert into bills (id, household_id, amount, bill_date) values (?, ?, 10, '2026-06-05')`,
      [billId, householdId],
    );
  });

  afterEach(async () => {
    await conn().rollback(trx);
  });

  /** Runs `action` in a savepoint and returns the error it fails with. */
  const failure = async (
    action: () => Promise<unknown>,
  ): Promise<{ code?: string; message: string }> => {
    await sql('savepoint expect_failure');
    try {
      await action();
    } catch (err) {
      await sql('rollback to savepoint expect_failure');
      return err as { code?: string; message: string };
    }
    throw new Error('expected to fail');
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

  const addImport = (row: Row = {}): Promise<string> =>
    insert('bank_imports', {
      household_id: householdId,
      bank: 'maib',
      format: 'pdf',
      // One import per file (HAN-68), so each call imports another file.
      file_sha256: createHash('sha256').update(randomUUID()).digest('hex'),
      ...row,
    });

  const addTransaction = (importId: string, row: Row = {}): Promise<string> =>
    insert('bank_transactions', {
      import_id: importId,
      household_id: householdId,
      row_index: 0,
      operation_date: '2026-06-05',
      amount: '-55.69',
      currency: 'MDL',
      raw_merchant: 'LINELLA 222',
      fingerprint: SHA,
      type: 'expense',
      ...row,
    });

  const count = async (table: string): Promise<number> => {
    const [row] = await sql(
      `select count(*)::int as n from ${table} where household_id = ?`,
      [householdId],
    );
    return Number(row?.['n']);
  };

  const run = async (
    Migration: MigrationClass,
    direction: 'up' | 'down',
  ): Promise<void> => {
    const migration = new Migration(orm.em.getDriver(), orm.config);
    migration[direction]();
    for (const query of migration.getQueries().map(String)) {
      // The test runs in a transaction, where nothing is built concurrently.
      await sql(query.replace(' concurrently', ''));
    }
  };

  it('saves and reads back a transaction', async () => {
    const em = fork();
    const household = em.getReference(Household, householdId);
    const bankImport = new BankImport();
    bankImport.household = household;
    bankImport.bank = BankCode.MAIB;
    bankImport.format = BankStatementFormat.PDF;
    bankImport.file_sha256 = SHA;
    const transaction = new BankTransaction();
    transaction.import = bankImport;
    transaction.household = household;
    transaction.row_index = 0;
    transaction.operation_date = '2026-06-05';
    transaction.amount = '-831.16';
    transaction.currency = Currency.MDL;
    transaction.original_amount = '-40.70';
    transaction.original_currency = Currency.EUR;
    transaction.raw_merchant = 'REWE Markt GmbH-Zw';
    transaction.fingerprint = SHA;
    transaction.type = BankTransactionType.EXPENSE;
    em.persist([bankImport, transaction]);
    await em.flush();
    em.clear();

    const found = await em.findOneOrFail(
      BankTransaction,
      { id: transaction.id },
      { populate: ['import'] },
    );
    expect(found).toMatchObject({
      row_index: 0,
      operation_date: '2026-06-05',
      amount: '-831.16',
      currency: Currency.MDL,
      original_amount: '-40.70',
      original_currency: Currency.EUR,
      raw_merchant: 'REWE Markt GmbH-Zw',
      fingerprint: SHA,
      type: BankTransactionType.EXPENSE,
      status: BankTransactionStatus.NEW,
    });
    expect(found.household.id).toBe(householdId);
    expect(found.import.id).toBe(bankImport.id);
    expect(found.import.status).toBe(BankImportStatus.PROCESSING);
    expect(found.import.created_at).toBeInstanceOf(Date);
  });

  it('finds rows by import', async () => {
    const importId = await addImport();
    const wanted = await addTransaction(importId);
    await addTransaction(await addImport());

    const em = fork();
    const bankImport = await em.findOneOrFail(
      BankImport,
      { id: importId },
      { populate: ['transactions'] },
    );
    expect(bankImport.transactions.getIdentifiers()).toEqual([wanted]);
    for (const where of [
      { import: importId },
      { import: bankImport },
      { import: { $in: [importId] } },
    ]) {
      const rows = await fork().find(BankTransaction, where);
      expect(rows.map((r) => r.id)).toEqual([wanted]);
    }
  });

  it('updates a row and moves it to another import', async () => {
    const id = await addTransaction(await addImport());
    const targetId = await addImport();

    const em = fork();
    const row = await em.findOneOrFail(BankTransaction, { id });
    row.status = BankTransactionStatus.SKIPPED;
    row.import = em.getReference(BankImport, targetId);
    await em.flush();

    expect(
      await sql(
        'select import_id, household_id, status from bank_transactions where id = ?',
        [id],
      ),
    ).toEqual([
      { import_id: targetId, household_id: householdId, status: 'skipped' },
    ]);
    expect(JSON.parse(JSON.stringify(row))).not.toHaveProperty('import_scope');
  });

  it('refuses a transaction of another household', async () => {
    const importId = await addImport();
    const err = await failure(() =>
      addTransaction(importId, { household_id: otherId }),
    );
    expect(err.code).toBe('23503');
    expect(err.message).toContain('bank_transactions_import_household_fkey');
  });

  it.each<[string, Row]>([
    ['bank_imports_error_code_check', { status: 'failed' }],
    [
      'bank_imports_error_code_check',
      { status: 'pending', error_code: 'parse_failed' },
    ],
    ['bank_imports_confirmed_at_check', { status: 'confirmed' }],
    [
      'bank_imports_confirmed_at_check',
      { status: 'pending', confirmed_at: '2026-12-24T10:00:00Z' },
    ],
    ['bank_imports_file_sha256_check', { file_sha256: 'abc' }],
    ['bank_imports_bank_check', { bank: null, status: 'pending' }],
    [
      'bank_imports_bank_check',
      {
        bank: null,
        status: 'confirmed',
        confirmed_at: '2026-12-24T10:00:00Z',
      },
    ],
  ])('%s refuses an import with %j', async (constraint, row) => {
    const err = await failure(() => addImport(row));
    expect(err.code).toBe('23514');
    expect(err.message).toContain(constraint);
  });

  it.each<[string, Row]>([
    ['bank_transactions_original_check', { original_amount: '-40.70' }],
    ['bank_transactions_original_check', { original_currency: 'EUR' }],
    ['bank_transactions_amount_check', { amount: '0' }],
    ['bank_transactions_fee_check', { fee: '-1' }],
    ['bank_transactions_amount_check', { amount: 'NaN' }],
    ['bank_transactions_fee_check', { fee: 'NaN' }],
    [
      'bank_transactions_original_check',
      { original_amount: 'NaN', original_currency: 'EUR' },
    ],
    ['bank_transactions_balance_after_check', { balance_after: 'NaN' }],
    ['bank_transactions_row_index_check', { row_index: -1 }],
    ['bank_transactions_account_mask_check', { account_mask: '12345' }],
    ['bank_transactions_fingerprint_check', { fingerprint: 'abc' }],
  ])('%s refuses a transaction with %j', async (constraint, row) => {
    const importId = await addImport();
    const err = await failure(() => addTransaction(importId, row));
    expect(err.code).toBe('23514');
    expect(err.message).toContain(constraint);
  });

  it('accepts a failed import with a code and a confirmed one with a time', async () => {
    await addImport({ status: 'failed', error_code: 'parse_failed' });
    await addImport({
      status: 'confirmed',
      confirmed_at: '2026-12-24T10:00:00Z',
    });
    expect(await count('bank_imports')).toBe(2);
  });

  it('refuses two rows with one index in an import', async () => {
    const importId = await addImport();
    await addTransaction(importId);
    const err = await failure(() => addTransaction(importId));
    expect(err.code).toBe('23505');
    expect(err.message).toContain('bank_transactions_import_row_unique');
  });

  it('deleting an import deletes its rows', async () => {
    const importId = await addImport();
    await addTransaction(importId);
    await sql('delete from bank_imports where id = ?', [importId]);
    expect(await count('bank_transactions')).toBe(0);
  });

  it('deleting a household deletes its imports and rows', async () => {
    await addTransaction(await addImport());
    await sql('delete from bills where id = ?', [billId]);
    await sql('delete from households where id = ?', [householdId]);
    expect(await count('bank_imports')).toBe(0);
    expect(await count('bank_transactions')).toBe(0);
  });

  it('deleting a bill keeps the transaction', async () => {
    const id = await addTransaction(await addImport(), {
      status: 'created',
      bill_id: billId,
    });
    await sql('delete from bills where id = ?', [billId]);
    expect(
      await sql('select status, bill_id from bank_transactions where id = ?', [
        id,
      ]),
    ).toEqual([{ status: 'created', bill_id: null }]);
  });

  it('migrates down and up again', async () => {
    const present = (): Promise<Row[]> =>
      sql(
        `select typname from pg_type
         where typname in ('bank_imports', 'bank_transactions', 'bank_code',
           'bank_statement_format', 'bank_import_status', 'bank_import_error',
           'bank_transaction_type', 'bank_transaction_status', 'currency_enum')
         order by typname`,
      );

    expect(await present()).toHaveLength(9);
    await run(Migration20261230120001_ValidateBankTransactionCategory, 'down');
    await run(Migration20261230120000_AddBankTransactionCategory, 'down');
    await run(Migration20261228140001_ValidateBankImportBankCheck, 'down');
    await run(Migration20261228140000_AddBankImportWarnings, 'down');
    await run(Migration20261224120000_AddBankImports, 'down');
    expect(await present()).toEqual([{ typname: 'currency_enum' }]);

    await run(Migration20261224120000_AddBankImports, 'up');
    await run(Migration20261228140000_AddBankImportWarnings, 'up');
    await run(Migration20261228140001_ValidateBankImportBankCheck, 'up');
    await run(Migration20261230120000_AddBankTransactionCategory, 'up');
    await run(Migration20261230120001_ValidateBankTransactionCategory, 'up');
    await addTransaction(await addImport());
    expect(await count('bank_transactions')).toBe(1);
  });

  describe('one transaction, one bill (HAN-67)', () => {
    const OTHER_SHA = 'b'.repeat(64);

    it.each<[string, Row, Row]>([
      ['fingerprint', { status: 'created' }, { status: 'created' }],
      ['fingerprint', { status: 'created' }, { status: 'linked' }],
      ['fingerprint', { status: 'linked' }, { status: 'linked' }],
      [
        'bank_tx_id',
        { status: 'created', bank_tx_id: 'A' },
        { status: 'linked', bank_tx_id: 'A', fingerprint: OTHER_SHA },
      ],
    ])('refuses the %s of %j again in %j', async (key, first, second) => {
      await addTransaction(await addImport(), first);
      const importId = await addImport();
      const err = await failure(() => addTransaction(importId, second));
      expect(err.code).toBe('23505');
      expect(err.message).toContain(
        `bank_transactions_household_${key}_unique`,
      );
    });

    it('a key binds only rows that became a bill', async () => {
      await addTransaction(await addImport(), { status: 'created' });
      const importId = await addImport();
      const statuses = [
        'new',
        'already_imported',
        'skipped',
        'skipped_by_user',
      ];
      for (const [row_index, status] of statuses.entries()) {
        await addTransaction(importId, { row_index, status });
      }
      expect(await count('bank_transactions')).toBe(5);

      const foreign = await addImport({ household_id: otherId });
      await addTransaction(foreign, {
        household_id: otherId,
        status: 'created',
      });
    });

    it('different bank ids may share a fingerprint', async () => {
      const importId = await addImport();
      for (const [row_index, bank_tx_id] of ['A', 'B'].entries()) {
        await addTransaction(importId, {
          row_index,
          bank_tx_id,
          status: 'created',
        });
      }
      expect(await count('bank_transactions')).toBe(2);
    });

    it('a deleted expense can be restored', async () => {
      const setStatus = (id: string, status: string): Promise<Row[]> =>
        sql('update bank_transactions set status = ? where id = ?', [
          status,
          id,
        ]);
      const original = await addTransaction(await addImport(), {
        status: 'created',
      });
      const duplicate = await addTransaction(await addImport(), {
        status: 'already_imported',
        duplicate_of_id: original,
      });
      await setStatus(original, 'skipped_by_user');
      await setStatus(duplicate, 'created');
      const err = await failure(() => setStatus(original, 'created'));
      expect(err.code).toBe('23505');
    });

    it('deleting the original keeps its duplicate', async () => {
      const importId = await addImport();
      const original = await addTransaction(importId);
      const id = await addTransaction(await addImport(), {
        status: 'already_imported',
        duplicate_of_id: original,
      });
      const loaded = await fork().findOneOrFail(BankTransaction, { id });
      expect(loaded.duplicate_of?.id).toBe(original);

      await sql('delete from bank_imports where id = ?', [importId]);
      expect(
        await sql(
          'select id, duplicate_of_id from bank_transactions where household_id = ?',
          [householdId],
        ),
      ).toEqual([{ id, duplicate_of_id: null }]);
    });

    it('migrates the duplicate link down and up', async () => {
      const migrations: MigrationClass[] = [
        Migration20261224150000_AddBankTransactionDuplicateOf,
        Migration20261224150001_ValidateBankTransactionDuplicateOfFk,
        Migration20261224150002_AddBankTransactionUniqueIndexes,
      ];
      const present = async (): Promise<unknown[]> =>
        (
          await sql(
            `select indexname as name from pg_indexes
             where tablename = 'bank_transactions' and indexname in (
               'bank_transactions_household_fingerprint_unique',
               'bank_transactions_household_bank_tx_id_unique',
               'bank_transactions_duplicate_of_id_index')
             union all
             select column_name from information_schema.columns
             where table_name = 'bank_transactions'
               and column_name = 'duplicate_of_id'`,
          )
        ).map((r) => r['name']);

      expect(await present()).toHaveLength(4);
      for (const migration of migrations.toReversed()) {
        await run(migration, 'down');
      }
      expect(await present()).toEqual([]);
      for (const migration of migrations) await run(migration, 'up');
      expect(await present()).toHaveLength(4);
    });
  });

  describe('an unknown bank and warnings (HAN-78)', () => {
    it.each([
      { status: 'processing' },
      { status: 'failed', error_code: 'unsupported_file' },
      { status: 'cancelled' },
    ])('accepts an import without a bank that is %j', async (row) => {
      await addImport({ bank: null, ...row });
      expect(await count('bank_imports')).toBe(1);
    });

    it('has no warnings by default', async () => {
      const id = await addImport();
      expect(
        await sql('select warnings from bank_imports where id = ?', [id]),
      ).toEqual([{ warnings: [] }]);
    });

    it('migrates down and up while a failed import has no bank', async () => {
      const kept = await addImport();
      await addTransaction(kept);
      await addImport({
        bank: null,
        status: 'failed',
        error_code: 'unsupported_file',
      });

      await run(Migration20261228140001_ValidateBankImportBankCheck, 'down');
      await run(Migration20261228140000_AddBankImportWarnings, 'down');
      expect(
        await sql('select id, bank from bank_imports where household_id = ?', [
          householdId,
        ]),
      ).toEqual([{ id: kept, bank: 'maib' }]);
      const err = await failure(() => addImport({ bank: null }));
      expect(err.code).toBe('23502');

      await run(Migration20261228140000_AddBankImportWarnings, 'up');
      await run(Migration20261228140001_ValidateBankImportBankCheck, 'up');
      await addImport({ bank: null });
      expect(await count('bank_imports')).toBe(2);
      expect(await count('bank_transactions')).toBe(1);
    });
  });

  describe('a suggested category (HAN-79)', () => {
    let categoryId = '';
    let subCategoryId = '';

    beforeEach(async () => {
      categoryId = await insert('categories', {
        household_id: householdId,
        name: 'Food',
      });
      subCategoryId = await insert('sub_categories', {
        category_id: categoryId,
        name: 'Bread',
      });
    });

    /** `category` and `sub` stand for the ids made above. */
    const suggestion = (
      category: boolean,
      sub: boolean,
      category_confidence: string | null,
    ): Row => ({
      category_id: category ? categoryId : null,
      sub_category_id: sub ? subCategoryId : null,
      category_confidence,
    });

    it.each<[boolean, boolean, string | null]>([
      [false, false, null],
      [false, false, '0'],
      [true, false, '0.8'],
      [true, true, '1'],
    ])(
      'accepts category %s, sub-category %s, confidence %s',
      async (category, sub, confidence) => {
        await addTransaction(
          await addImport(),
          suggestion(category, sub, confidence),
        );
        expect(await count('bank_transactions')).toBe(1);
      },
    );

    it.each<[boolean, boolean, string | null]>([
      [true, false, null],
      [false, true, '0.8'],
      [false, false, '1.1'],
      [false, false, '-0.1'],
      [false, false, 'NaN'],
    ])(
      'refuses category %s, sub-category %s, confidence %s',
      async (category, sub, confidence) => {
        const importId = await addImport();
        const err = await failure(() =>
          addTransaction(importId, suggestion(category, sub, confidence)),
        );
        expect(err.code).toBe('23514');
        expect(err.message).toContain('bank_transactions_category_check');
      },
    );

    it('refuses an unknown category', async () => {
      const importId = await addImport();
      const err = await failure(() =>
        addTransaction(importId, {
          category_id: randomUUID(),
          category_confidence: '0.8',
        }),
      );
      expect(err.code).toBe('23503');
      expect(err.message).toContain('bank_transactions_category_id_fkey');
    });

    it('reads the confidence as a number', async () => {
      const id = await addTransaction(
        await addImport(),
        suggestion(true, true, '0.85'),
      );
      const row = await fork().findOneOrFail(BankTransaction, { id });
      expect(row.category_confidence).toBe(0.85);
      expect(row.category?.id).toBe(categoryId);
      expect(row.sub_category?.id).toBe(subCategoryId);
    });

    it('migrates the columns down and up', async () => {
      const present = async (): Promise<number> =>
        (
          await sql(
            `select 1 from information_schema.columns
             where table_name = 'bank_transactions' and column_name in
               ('category_id', 'sub_category_id', 'category_confidence')`,
          )
        ).length;

      // As the commit of what beforeEach wrote would: a table with pending
      // trigger events cannot be altered.
      await sql('set constraints all immediate');
      expect(await present()).toBe(3);
      await run(
        Migration20261230120001_ValidateBankTransactionCategory,
        'down',
      );
      await run(Migration20261230120000_AddBankTransactionCategory, 'down');
      expect(await present()).toBe(0);
      await run(Migration20261230120000_AddBankTransactionCategory, 'up');
      await run(Migration20261230120001_ValidateBankTransactionCategory, 'up');
      expect(await present()).toBe(3);
    });
  });

  describe('one import per file (HAN-68)', () => {
    const FILE_INDEX = 'bank_imports_household_file_unique';
    const confirmed_at = '2026-12-24T10:00:00Z';

    it.each([
      { status: 'processing' },
      { status: 'pending' },
      { status: 'confirmed', confirmed_at },
    ])('refuses the file of an import that is %j', async (first) => {
      await addImport({ ...first, file_sha256: SHA });
      const err = await failure(() => addImport({ file_sha256: SHA }));
      expect(err.code).toBe('23505');
      expect(err.message).toContain(FILE_INDEX);
    });

    it.each([
      { status: 'cancelled' },
      { status: 'failed', error_code: 'parse_failed' },
    ])('accepts the file of an import that is %j', async (first) => {
      await addImport({ ...first, file_sha256: SHA });
      await addImport({ file_sha256: SHA });
      expect(await count('bank_imports')).toBe(2);
    });

    it('accepts the file in another household', async () => {
      await addImport({ file_sha256: SHA });
      await addImport({ file_sha256: SHA, household_id: otherId });
      expect(await count('bank_imports')).toBe(1);
    });

    it('migrates the file index down and up', async () => {
      const present = async (): Promise<number> =>
        (
          await sql('select 1 from pg_indexes where indexname = ?', [
            FILE_INDEX,
          ])
        ).length;

      expect(await present()).toBe(1);
      await run(Migration20261224160000_AddBankImportFileUnique, 'down');
      expect(await present()).toBe(0);
      await run(Migration20261224160000_AddBankImportFileUnique, 'up');
      expect(await present()).toBe(1);
    });
  });
});
