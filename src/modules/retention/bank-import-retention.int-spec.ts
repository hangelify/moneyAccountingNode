import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { BankCode } from '../../types/bank-code.enum';
import { BankImportStatus } from '../../types/bank-import-status.enum';
import { BankStatementFormat } from '../../types/bank-statement-format.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { BankImportService, BankTransactionDedupService } from '../bank-import';
import { RetentionService } from './retention.service';

type Row = Record<string, unknown>;

const DAY_MS = 86_400_000;
const BATCH_SIZE = 2;
const MERCHANT = 'P2P de IVAN POPESCU';

const DIRTY = [
  { kind: 'unread_row', page: 3, text: MERCHANT },
  { kind: 'total_missing', total: 'in' },
];
const CLEAN = [
  { kind: 'unread_row', page: 3 },
  { kind: 'total_missing', total: 'in' },
];

const newHash = (): string =>
  createHash('sha256').update(randomUUID()).digest('hex');

// Retention of bank statements (HAN-71). The job opens its own transactions,
// so the data is committed and removed at the end.
describe('Bank import retention (PostgreSQL)', () => {
  let orm: MikroORM;
  let imports: BankImportService;
  let retention: RetentionService;
  const userId = randomUUID();
  const householdId = randomUUID();
  const deletedHouseholdId = randomUUID();
  // Relative to the real clock, which the job reads itself.
  const started = Date.now();
  const daysAgo = (days: number): Date => new Date(started - days * DAY_MS);

  const sql = (
    query: string,
    params: unknown[] = [],
    tx?: EntityManager,
  ): Promise<Row[]> =>
    orm.em
      .getConnection()
      .execute<Row[]>(query, params, 'all', tx?.getTransactionContext());

  const insert = async (
    table: string,
    row: Row,
    tx?: EntityManager,
  ): Promise<string> => {
    const values = { id: randomUUID(), ...row };
    const columns = Object.keys(values);
    await sql(
      `insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`,
      Object.values(values),
      tx,
    );
    return values.id;
  };

  const addRow = (
    importId: string,
    row: Row = {},
    tx?: EntityManager,
  ): Promise<string> =>
    insert(
      'bank_transactions',
      {
        import_id: importId,
        household_id: householdId,
        row_index: 0,
        operation_date: '2026-06-05',
        amount: '-55.69',
        currency: 'MDL',
        raw_merchant: MERCHANT,
        raw_description: 'IBAN MD00',
        balance_after: '99.00',
        fingerprint: newHash(),
        type: 'transfer',
        ...row,
      },
      tx,
    );

  /** An import uploaded `age` days ago, without rows. */
  const emptyImport = (
    status: BankImportStatus,
    age: number,
    fields: Row = {},
  ): Promise<string> =>
    insert('bank_imports', {
      household_id: householdId,
      bank: 'maib',
      format: 'pdf',
      file_sha256: newHash(),
      status,
      error_code: status === BankImportStatus.FAILED ? 'parse_failed' : null,
      confirmed_at: status === BankImportStatus.CONFIRMED ? daysAgo(age) : null,
      created_at: daysAgo(age),
      ...fields,
    });

  /** The same with one row that names a person. */
  const importOf = async (
    status: BankImportStatus,
    age: number,
    fields: Row = {},
  ): Promise<string> => {
    const id = await emptyImport(status, age, fields);
    const { household_id = householdId } = fields;
    await addRow(id, { household_id });
    return id;
  };

  const state = async (id: string): Promise<Row | undefined> =>
    (
      await sql(
        `select i.status,
                (select count(*)::int from bank_transactions t where t.import_id = i.id) as rows
         from bank_imports i where i.id = ?`,
        [id],
      )
    )[0];

  const warningsOf = async (id: string): Promise<unknown> =>
    (await sql('select warnings from bank_imports where id = ?', [id]))[0]?.[
      'warnings'
    ];

  const CANCELLED = { status: 'cancelled', rows: 0 };

  /** Fails when the job waits for a lock the caller holds. */
  const withoutWaiting = <T>(job: Promise<T>): Promise<T> =>
    Promise.race([
      job,
      setTimeout(5_000, undefined, { ref: false }).then(() => {
        throw new Error('The job waits for a lock');
      }),
    ]);

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    imports = new BankImportService(orm.em);
    retention = new RetentionService(
      orm.em,
      {
        refreshTokenDays: 7,
        sessionDays: 30,
        aiAuditRawDays: 30,
        unconfirmedImportDays: 7,
        bankTextDays: 30,
      },
      BATCH_SIZE,
    );
    await insert('users', {
      id: userId,
      first_name: 'Retention',
      email: `bank-retention-${userId}@example.com`,
      password: 'x',
    });
    for (const [id, deleted_at] of [
      [householdId, null],
      [deletedHouseholdId, daysAgo(1)],
    ]) {
      await insert('households', {
        id,
        name: 'Retention',
        created_by: userId,
        currency: 'MDL',
        deleted_at,
      });
    }
  });

  afterAll(async () => {
    await sql('delete from households where id in (?, ?)', [
      householdId,
      deletedHouseholdId,
    ]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close();
  });

  describe('cancelAbandonedImports', () => {
    it.each([BankImportStatus.PENDING, BankImportStatus.PROCESSING])(
      'cancels an old %s import and deletes its rows',
      async (status) => {
        const id = await importOf(status, 8);
        await retention.cancelAbandonedImports();
        expect(await state(id)).toEqual(CANCELLED);
      },
    );

    it.each([BankImportStatus.PENDING, BankImportStatus.PROCESSING])(
      'leaves a fresh %s import',
      async (status) => {
        const id = await importOf(status, 6);
        await retention.cancelAbandonedImports();
        expect(await state(id)).toEqual({ status, rows: 1 });
      },
    );

    it.each([BankImportStatus.FAILED, BankImportStatus.CONFIRMED])(
      'leaves an old %s import',
      async (status) => {
        const id = await importOf(status, 60);
        await retention.cancelAbandonedImports();
        expect(await state(id)).toEqual({ status, rows: 1 });
      },
    );

    it('cleans a deleted budget', async () => {
      const id = await importOf(BankImportStatus.PENDING, 8, {
        household_id: deletedHouseholdId,
      });
      await retention.cancelAbandonedImports();
      expect(await state(id)).toEqual(CANCELLED);
    });

    it('ends like BankImportService.cancel', async () => {
      const warnings = JSON.stringify(DIRTY);
      const byUser = await importOf(BankImportStatus.PENDING, 8, { warnings });
      const byJob = await importOf(BankImportStatus.PENDING, 8, { warnings });
      const columns = async (id: string): Promise<Row[]> =>
        sql(
          `select to_jsonb(i) - 'id' - 'file_sha256' as row from bank_imports i where i.id = ?`,
          [id],
        );

      await imports.cancel(householdId, byUser);
      await retention.cancelAbandonedImports();

      expect(await columns(byJob)).toEqual(await columns(byUser));
      expect(await warningsOf(byJob)).toEqual(CLEAN);
      expect(await state(byUser)).toEqual(CANCELLED);
      expect(await state(byJob)).toEqual(CANCELLED);
    });

    it('lets the same file in again', async () => {
      const fileSha256 = newHash();
      const old = await importOf(BankImportStatus.PROCESSING, 8, {
        file_sha256: fileSha256,
      });
      await retention.cancelAbandonedImports();

      const { id } = await imports.create({
        householdId,
        userId,
        format: BankStatementFormat.PDF,
        fileSha256,
      });
      expect(id).not.toBe(old);
    });

    it('works through more imports than one batch', async () => {
      const ids: string[] = [];
      for (const age of [8, 9, 10]) {
        ids.push(await importOf(BankImportStatus.PENDING, age));
      }
      expect(await retention.cancelAbandonedImports()).toBeGreaterThanOrEqual(
        ids.length,
      );
      for (const id of ids) expect(await state(id)).toEqual(CANCELLED);
    });

    it('skips an import whose statement is being saved', async () => {
      const id = await emptyImport(BankImportStatus.PROCESSING, 8);
      await orm.em.fork().transactional(async (tx) => {
        expect(
          await imports.finishParsing(tx, id, {
            bank: BankCode.MAIB,
            warnings: [],
          }),
        ).toBe(true);
        await addRow(id, {}, tx);
        await withoutWaiting(retention.cancelAbandonedImports());
      });
      expect(await state(id)).toEqual({ status: 'pending', rows: 1 });

      await retention.cancelAbandonedImports();
      expect(await state(id)).toEqual(CANCELLED);
    });

    it('skips an import that is being confirmed', async () => {
      const id = await importOf(BankImportStatus.PENDING, 8);
      await orm.em.fork().transactional(async (tx) => {
        await sql(
          `update bank_imports set status = 'confirmed', confirmed_at = now() where id = ?`,
          [id],
          tx,
        );
        await withoutWaiting(retention.cancelAbandonedImports());
      });
      expect(await state(id)).toEqual({ status: 'confirmed', rows: 1 });

      await retention.cancelAbandonedImports();
      expect(await state(id)).toEqual({ status: 'confirmed', rows: 1 });
    });
  });

  /** An import uploaded 60 days ago and confirmed `age` days ago. */
  const confirmed = (age: number, fields: Row = {}): Promise<string> =>
    emptyImport(BankImportStatus.CONFIRMED, 60, {
      confirmed_at: daysAgo(age),
      ...fields,
    });

  describe('scrubBankText', () => {
    const { EXPENSE, TRANSFER } = BankTransactionType;

    const text = async (id: string): Promise<Row | undefined> =>
      (
        await sql(
          `select raw_merchant, raw_description, balance_after
           from bank_transactions where id = ?`,
          [id],
        )
      )[0];

    const wholeRow = (id: string): Promise<Row[]> =>
      sql(`select to_jsonb(t) as row from bank_transactions t where t.id = ?`, [
        id,
      ]);

    const otherColumns = (id: string): Promise<Row[]> =>
      sql(
        `select to_jsonb(t) - 'raw_merchant' - 'raw_description' - 'balance_after' as row
         from bank_transactions t where t.id = ?`,
        [id],
      );

    const cleared = (raw_merchant = ''): Row => ({
      raw_merchant,
      raw_description: null,
      balance_after: null,
    });

    it.each(Object.values(BankTransactionType))(
      'clears a %s row',
      async (type) => {
        const row = await addRow(await confirmed(31), { type });
        const before = await otherColumns(row);

        await retention.scrubBankText();

        expect(await text(row)).toEqual(
          cleared(type === EXPENSE ? MERCHANT : ''),
        );
        expect(await otherColumns(row)).toEqual(before);
      },
    );

    it('leaves a statement confirmed 29 days ago', async () => {
      const row = await addRow(await confirmed(29));
      const before = await wholeRow(row);
      await retention.scrubBankText();
      expect(await wholeRow(row)).toEqual(before);
    });

    it('cleans a deleted budget', async () => {
      const household_id = deletedHouseholdId;
      const row = await addRow(await confirmed(31, { household_id }), {
        household_id,
      });
      await retention.scrubBankText();
      expect(await text(row)).toEqual(cleared());
    });

    it('does not rewrite cleared rows', async () => {
      const importId = await confirmed(31);
      await addRow(importId, { type: EXPENSE });
      await addRow(importId, { type: TRANSFER, row_index: 1 });
      const versions = (): Promise<Row[]> =>
        sql(
          `select id, xmin::text from bank_transactions where import_id = ? order by row_index`,
          [importId],
        );
      await retention.scrubBankText();
      const before = await versions();

      expect(await retention.scrubBankText()).toBe(0);
      expect(await versions()).toEqual(before);
    });

    it('clears a row that has only a merchant', async () => {
      const row = await addRow(await confirmed(31), {
        raw_description: null,
        balance_after: null,
      });
      await retention.scrubBankText();
      expect(await text(row)).toEqual(cleared());
    });

    it('still recognizes a cleared transaction', async () => {
      const fingerprint = newHash();
      const original = await addRow(await confirmed(31), {
        type: EXPENSE,
        status: 'created',
        fingerprint,
      });
      await retention.scrubBankText();
      expect(await text(original)).toEqual(cleared(MERCHANT));

      const again = await emptyImport(BankImportStatus.PENDING, 0);
      const copy = await addRow(again, { type: EXPENSE, fingerprint });
      const marked = await orm.em
        .fork()
        .transactional((tx) =>
          new BankTransactionDedupService().markAlreadyImported(tx, again),
        );

      expect(marked).toBe(1);
      expect(
        await sql(
          'select status, duplicate_of_id from bank_transactions where id = ?',
          [copy],
        ),
      ).toEqual([{ status: 'already_imported', duplicate_of_id: original }]);
    });

    it('works through more rows than one batch', async () => {
      const importId = await confirmed(31);
      const rows: string[] = [];
      for (const row_index of [0, 1, 2]) {
        rows.push(await addRow(importId, { row_index }));
      }
      expect(await retention.scrubBankText()).toBeGreaterThanOrEqual(
        rows.length,
      );
      for (const row of rows) expect(await text(row)).toEqual(cleared());
    });

    it('skips a row another transaction holds', async () => {
      const row = await addRow(await confirmed(31));
      const before = await wholeRow(row);
      await orm.em.fork().transactional(async (tx) => {
        await sql(
          'select id from bank_transactions where id = ? for update',
          [row],
          tx,
        );
        await withoutWaiting(retention.scrubBankText());
      });
      expect(await wholeRow(row)).toEqual(before);

      await retention.scrubBankText();
      expect(await text(row)).toEqual(cleared());
    });
  });

  describe('scrubBankWarnings', () => {
    const withWarnings = (age: number, fields: Row = {}): Promise<string> =>
      confirmed(age, { warnings: JSON.stringify(DIRTY), ...fields });

    const otherColumns = (id: string): Promise<Row[]> =>
      sql(
        `select to_jsonb(i) - 'warnings' as row from bank_imports i where i.id = ?`,
        [id],
      );

    it('erases the text of warnings confirmed 31 days ago', async () => {
      const id = await withWarnings(31);
      await addRow(id);
      const before = await otherColumns(id);
      await retention.scrubBankWarnings();
      expect(await warningsOf(id)).toEqual(CLEAN);
      expect(await otherColumns(id)).toEqual(before);
    });

    it('leaves those confirmed 29 days ago', async () => {
      const id = await withWarnings(29);
      await retention.scrubBankWarnings();
      expect(await warningsOf(id)).toEqual(DIRTY);
    });

    it('erases it in an import without rows', async () => {
      const id = await withWarnings(31);
      await retention.scrubBankWarnings();
      expect(await warningsOf(id)).toEqual(CLEAN);
    });

    it('cleans a deleted budget', async () => {
      const id = await withWarnings(31, { household_id: deletedHouseholdId });
      await retention.scrubBankWarnings();
      expect(await warningsOf(id)).toEqual(CLEAN);
    });

    it('does not rewrite cleared warnings', async () => {
      const id = await withWarnings(31);
      const version = (): Promise<Row[]> =>
        sql('select xmin::text from bank_imports where id = ?', [id]);
      await retention.scrubBankWarnings();
      const before = await version();

      expect(await retention.scrubBankWarnings()).toBe(0);
      expect(await version()).toEqual(before);
    });

    it('works through more imports than one batch', async () => {
      const ids: string[] = [];
      for (const age of [31, 32, 33]) ids.push(await withWarnings(age));
      expect(await retention.scrubBankWarnings()).toBe(ids.length);
      for (const id of ids) expect(await warningsOf(id)).toEqual(CLEAN);
    });

    it('skips an import another transaction holds', async () => {
      const id = await withWarnings(31);
      await orm.em.fork().transactional(async (tx) => {
        await sql(
          'select id from bank_imports where id = ? for update',
          [id],
          tx,
        );
        await withoutWaiting(retention.scrubBankWarnings());
      });
      expect(await warningsOf(id)).toEqual(DIRTY);

      await retention.scrubBankWarnings();
      expect(await warningsOf(id)).toEqual(CLEAN);
    });
  });

  describe('runScheduled', () => {
    afterEach(() => jest.restoreAllMocks());

    it('logs counts only', async () => {
      const log = jest.spyOn(Logger.prototype, 'log').mockReturnValue();
      const error = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
      const warnings = JSON.stringify(DIRTY);
      const abandoned = await importOf(BankImportStatus.PENDING, 8, {
        warnings,
      });
      const old = await importOf(BankImportStatus.CONFIRMED, 31, { warnings });

      await retention.runScheduled();

      expect(await state(abandoned)).toEqual(CANCELLED);
      expect(
        await sql(
          'select raw_merchant from bank_transactions where import_id = ?',
          [old],
        ),
      ).toEqual([{ raw_merchant: '' }]);
      expect(await warningsOf(old)).toEqual(CLEAN);
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).toContain('abandoned bank import(s)');
      expect(logged).toContain('bank transaction text(s)');
      expect(logged).toContain('bank import warning(s)');
      expect(logged).not.toMatch(/POPESCU|IBAN/);
      expect(error).not.toHaveBeenCalled();
    });
  });
});
