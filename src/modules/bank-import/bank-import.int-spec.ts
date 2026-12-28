import { createHash, randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { BankCode } from '../../types/bank-code.enum';
import { BankImportErrorCode } from '../../types/bank-import-error.enum';
import { BankImportStatus } from '../../types/bank-import-status.enum';
import { BankStatementFormat } from '../../types/bank-statement-format.enum';
import type { StatementWarning } from '../../types/bank-statement-warning';
import { BankImportService } from './bank-import.service';

type Row = Record<string, unknown>;

const WARNINGS: StatementWarning[] = [
  { kind: 'unread_row', page: 3, text: 'P2P IVAN' },
];

const newHash = (): string =>
  createHash('sha256').update(randomUUID()).digest('hex');

// The states of a bank statement import (HAN-68). The service opens its own
// transactions, so the data is committed and removed at the end.
describe('BankImportService (PostgreSQL)', () => {
  let orm: MikroORM;
  let service: BankImportService;
  const userId = randomUUID();
  const householdId = randomUUID();
  const otherId = randomUUID();

  const sql = (query: string, params: unknown[] = []): Promise<Row[]> =>
    orm.em.getConnection().execute<Row[]>(query, params);

  const create = (
    fileSha256 = newHash(),
    household = householdId,
  ): Promise<{ id: string }> =>
    service.create({
      householdId: household,
      userId,
      format: BankStatementFormat.PDF,
      fileSha256,
    });

  /** An import in any state, with one row. */
  const importIn = async (
    status: BankImportStatus,
    fileSha256?: string,
  ): Promise<string> => {
    const { id } = await create(fileSha256);
    await sql(
      `update bank_imports set status = ?::bank_import_status, bank = 'maib', error_code = ?::bank_import_error, confirmed_at = ?
       where id = ?`,
      [
        status,
        status === BankImportStatus.FAILED ? 'parse_failed' : null,
        status === BankImportStatus.CONFIRMED ? '2026-12-24T10:00:00Z' : null,
        id,
      ],
    );
    await sql(ADD_ROW, [randomUUID(), id, householdId]);
    return id;
  };

  const ADD_ROW = `insert into bank_transactions
    (id, import_id, household_id, row_index, operation_date, amount, currency, raw_merchant, fingerprint, type)
    values (?, ?, ?, 0, '2026-06-05', '-55.69', 'MDL', 'LINELLA 222', '${'a'.repeat(64)}', 'expense')`;

  const state = async (id: string): Promise<Row | undefined> =>
    (
      await sql(
        `select i.status, i.error_code, i.bank, i.warnings, jsonb_typeof(i.warnings) as type,
                (select count(*)::int from bank_transactions t where t.import_id = i.id) as rows
         from bank_imports i where i.id = ?`,
        [id],
      )
    )[0];

  /** Saves a row when the import may still take it, as an upload does. */
  const finish = (id: string): Promise<boolean> =>
    orm.em.fork().transactional(async (tx) => {
      const finished = await service.finishParsing(tx, id, {
        bank: BankCode.MAIB,
        warnings: WARNINGS,
      });
      if (finished) {
        await tx
          .getConnection()
          .execute(
            ADD_ROW,
            [randomUUID(), id, householdId],
            'run',
            tx.getTransactionContext(),
          );
      }
      return finished;
    });

  const conflictOf = async (action: Promise<unknown>): Promise<unknown> => {
    const err: unknown = await action.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConflictException);
    return (err as ConflictException).getResponse();
  };

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    service = new BankImportService(orm.em);
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Import', ?, 'x')`,
      [userId, `bank-import-${userId}@example.com`],
    );
    for (const id of [householdId, otherId]) {
      await sql(
        `insert into households (id, name, created_by, currency) values (?, 'Import', ?, 'MDL')`,
        [id, userId],
      );
    }
  });

  afterAll(async () => {
    await sql('delete from households where id in (?, ?)', [
      householdId,
      otherId,
    ]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close();
  });

  describe('create', () => {
    it('creates a processing import', async () => {
      const hash = newHash();
      const { id } = await create(hash);
      expect(
        await sql(
          `select household_id, bank, format, file_sha256, status, created_by_user_id, error_code, confirmed_at, warnings
           from bank_imports where id = ?`,
          [id],
        ),
      ).toEqual([
        {
          household_id: householdId,
          bank: null,
          format: 'pdf',
          file_sha256: hash,
          status: 'processing',
          created_by_user_id: userId,
          error_code: null,
          confirmed_at: null,
          warnings: [],
        },
      ]);
    });

    it.each([
      BankImportStatus.PROCESSING,
      BankImportStatus.PENDING,
      BankImportStatus.CONFIRMED,
    ])('refuses the file of a %s import', async (status) => {
      const hash = newHash();
      const id = await importIn(status, hash);
      expect(await conflictOf(create(hash))).toEqual({
        statusCode: 409,
        message: expect.any(String) as string,
        reason: 'file_already_imported',
        import_id: id,
        status,
      });
    });

    it.each([BankImportStatus.CANCELLED, BankImportStatus.FAILED])(
      'accepts the file of a %s import again',
      async (status) => {
        const hash = newHash();
        const first = await importIn(status, hash);
        const { id } = await create(hash);
        expect(id).not.toBe(first);
      },
    );

    it('accepts the file in another household', async () => {
      const hash = newHash();
      const first = await create(hash);
      const second = await create(hash, otherId);
      expect(second.id).not.toBe(first.id);
    });

    it('two uploads at once make one import', async () => {
      const hash = newHash();
      const results = await Promise.allSettled([create(hash), create(hash)]);
      const saved = results.flatMap((r) =>
        r.status === 'fulfilled' ? [r.value.id] : [],
      );
      const refused = results.flatMap((r) =>
        r.status === 'rejected' ? [r.reason as ConflictException] : [],
      );
      expect(saved).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0]?.getResponse()).toMatchObject({
        reason: 'file_already_imported',
        import_id: saved[0],
      });
    });
  });

  describe('the end of parsing', () => {
    it('finishes once', async () => {
      const { id } = await create();
      expect(await finish(id)).toBe(true);
      expect(await state(id)).toEqual({
        status: 'pending',
        error_code: null,
        bank: 'maib',
        warnings: WARNINGS,
        type: 'array',
        rows: 1,
      });
      expect(await finish(id)).toBe(false);
    });

    it.each([
      [BankImportErrorCode.PARSE_FAILED, BankCode.MAIB],
      [BankImportErrorCode.UNSUPPORTED_FILE, null],
    ])('marks a failure with %s and bank %s', async (code, bank) => {
      const { id } = await create();
      const fail = (): Promise<boolean> => service.markFailed(id, code, bank);
      expect(await fail()).toBe(true);
      expect(await state(id)).toEqual({
        status: 'failed',
        error_code: code,
        bank,
        warnings: [],
        type: 'array',
        rows: 0,
      });
      expect(await fail()).toBe(false);
    });

    it('stores no warnings of an import cancelled meanwhile', async () => {
      const { id } = await create();
      await service.cancel(householdId, id);
      expect(await finish(id)).toBe(false);
      expect(await state(id)).toMatchObject({
        status: 'cancelled',
        warnings: [],
      });
    });

    it.each([BankImportStatus.CANCELLED, BankImportStatus.CONFIRMED])(
      'leaves a %s import as it is',
      async (status) => {
        const id = await importIn(status);
        const before = await state(id);
        expect(await finish(id)).toBe(false);
        expect(
          await service.markFailed(
            id,
            BankImportErrorCode.INTERNAL_ERROR,
            null,
          ),
        ).toBe(false);
        expect(await state(id)).toEqual(before);
      },
    );
  });

  describe('cancel', () => {
    it.each([BankImportStatus.PROCESSING, BankImportStatus.PENDING])(
      'cancels a %s import and deletes its rows only',
      async (status) => {
        const id = await importIn(status);
        const other = await importIn(BankImportStatus.PENDING);
        await service.cancel(householdId, id);
        expect(await state(id)).toMatchObject({ status: 'cancelled', rows: 0 });
        expect(await state(other)).toMatchObject({
          status: 'pending',
          rows: 1,
        });
        // Again: nothing to do, no error.
        await expect(service.cancel(householdId, id)).resolves.toBeUndefined();
      },
    );

    it('erases the text of warnings', async () => {
      const { id } = await create();
      await finish(id);
      expect(await state(id)).toMatchObject({ warnings: WARNINGS });
      await service.cancel(householdId, id);
      expect(await state(id)).toEqual({
        status: 'cancelled',
        error_code: null,
        bank: 'maib',
        warnings: [{ kind: 'unread_row', page: 3 }],
        type: 'array',
        rows: 0,
      });
    });

    it.each([BankImportStatus.CONFIRMED, BankImportStatus.FAILED])(
      'refuses a %s import',
      async (status) => {
        const id = await importIn(status);
        expect(await conflictOf(service.cancel(householdId, id))).toEqual({
          statusCode: 409,
          message: expect.any(String) as string,
          reason: 'not_cancellable',
          status,
        });
        expect(await state(id)).toMatchObject({ status, rows: 1 });
      },
    );

    it("does not find an unknown import or another household's", async () => {
      const id = await importIn(BankImportStatus.PENDING);
      await expect(service.cancel(otherId, id)).rejects.toThrow(
        NotFoundException,
      );
      await expect(service.cancel(householdId, randomUUID())).rejects.toThrow(
        NotFoundException,
      );
      expect(await state(id)).toMatchObject({ status: 'pending', rows: 1 });
    });

    /** Waits until `n` connections wait for the lock of an import. */
    const blocked = async (n: number): Promise<void> => {
      for (let attempt = 0; attempt < 200; attempt++) {
        const rows = await sql(
          `select 1 from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'
             and query like '%"bank_imports"%'`,
        );
        if (rows.length >= n) return;
        await setTimeout(10);
      }
      throw new Error(`Fewer than ${String(n)} waited for the import`);
    };

    it.each([
      { first: 'cancel', finished: false },
      { first: 'finish', finished: true },
    ])(
      'cancel and finish at once, $first first',
      async ({ first, finished }) => {
        const { id } = await create();
        const cancel = (): Promise<unknown> => service.cancel(householdId, id);
        const parse = (): Promise<unknown> => finish(id);
        const queue = first === 'cancel' ? [cancel, parse] : [parse, cancel];

        // Both wait behind this lock and get it in the order they came.
        const results = await orm.em.fork().transactional(async (tx) => {
          await tx
            .getConnection()
            .execute(
              'select 1 from bank_imports where id = ? for update',
              [id],
              'all',
              tx.getTransactionContext(),
            );
          const running: Promise<unknown>[] = [];
          for (const start of queue) {
            running.push(start());
            await blocked(running.length);
          }
          return { running };
        });
        const settled = await Promise.all(results.running);

        expect(settled[first === 'cancel' ? 1 : 0]).toBe(finished);
        expect(await state(id)).toMatchObject({ status: 'cancelled', rows: 0 });
      },
    );
  });
});
