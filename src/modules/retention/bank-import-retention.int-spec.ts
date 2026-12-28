import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { MikroORM, type EntityManager } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { BankCode } from '../../types/bank-code.enum';
import { BankImportStatus } from '../../types/bank-import-status.enum';
import { BankStatementFormat } from '../../types/bank-statement-format.enum';
import { BankImportService } from '../bank-import';
import { RetentionService } from './retention.service';

type Row = Record<string, unknown>;

const DAY_MS = 86_400_000;
const BATCH_SIZE = 2;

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
        raw_merchant: 'P2P de IVAN POPESCU',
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
      const byUser = await importOf(BankImportStatus.PENDING, 8);
      const byJob = await importOf(BankImportStatus.PENDING, 8);
      const columns = async (id: string): Promise<Row[]> =>
        sql(
          `select to_jsonb(i) - 'id' - 'file_sha256' as row from bank_imports i where i.id = ?`,
          [id],
        );

      await imports.cancel(householdId, byUser);
      await retention.cancelAbandonedImports();

      expect(await columns(byJob)).toEqual(await columns(byUser));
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
        bank: BankCode.MAIB,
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
        expect(await imports.finishParsing(tx, id)).toBe(true);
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
});
