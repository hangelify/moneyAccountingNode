import { randomUUID } from 'node:crypto';
import { HttpException, Logger } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { Market } from '../../entities/market.entity';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { BankCode } from '../../types/bank-code.enum';
import { BankImportErrorCode } from '../../types/bank-import-error.enum';
import { BankStatementFormat } from '../../types/bank-statement-format.enum';
import { Currency } from '../../types/currency.enum';
import { BankLinkService } from '../bill';
import { BillDuplicatesService } from '../bill/testing';
import { MarketService } from '../market';
import { BankImportPreviewService } from './bank-import-preview.service';
import { BankImportUploadService } from './bank-import-upload.service';
import { BankImportService } from './bank-import.service';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';
import type { BankImportPreviewDto } from './dto/bank-import-preview.dto';
import { StatementSaver } from './statement-saver.service';
import type {
  ParsedOperation,
  ParsedStatement,
} from './statement/parsed-statement';
import { StatementReadError } from './statement/read-statement';

type Row = Record<string, unknown>;

const operation = (fields: Partial<ParsedOperation> = {}): ParsedOperation => ({
  account_mask: '0000',
  operation_date: '2026-06-05',
  booking_date: '2026-06-07',
  amount: '-55.69',
  currency: Currency.MDL,
  original_amount: null,
  original_currency: null,
  fee: null,
  balance_after: '99.00',
  raw_merchant: 'LINELLA 222',
  ...fields,
});

const statement = (
  operations: ParsedOperation[],
  warnings: ParsedStatement['warnings'] = [],
): ParsedStatement => ({
  bank: BankCode.MAIB,
  format: BankStatementFormat.PDF,
  operations,
  warnings,
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
}

function deferred<T>(): Deferred<T> {
  const settle = {} as Omit<Deferred<T>, 'promise'>;
  const promise = new Promise<T>((resolve, reject) => {
    Object.assign(settle, { resolve, reject });
  });
  return { promise, ...settle };
}

const WARNING = { kind: 'unread_row', page: 3, text: 'P2P IVAN' } as const;

// Uploading a statement (HAN-78) with a parser that answers what a test says.
// The service opens its own transactions, so the data is committed and
// removed at the end.
describe('BankImportUploadService (PostgreSQL)', () => {
  let orm: MikroORM;
  let imports: BankImportService;
  let service: BankImportUploadService;
  const parse = jest.fn<Promise<ParsedStatement>, [Uint8Array]>();
  const userId = randomUUID();
  const householdId = randomUUID();

  const sql = (query: string, params: unknown[] = []): Promise<Row[]> =>
    orm.em.getConnection().execute<Row[]>(query, params);

  /** Another file each time. */
  const upload = (): Promise<BankImportPreviewDto> =>
    service.upload({ householdId, userId, file: Buffer.from(randomUUID()) });

  const refusalOf = async (action: Promise<unknown>): Promise<unknown> => {
    const err: unknown = await action.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpException);
    return (err as HttpException).getResponse();
  };

  /** The household's only import. */
  const state = async (): Promise<Row> => {
    const rows = await sql(
      `select i.id, i.status, i.error_code, i.bank, i.warnings,
              (select count(*)::int from bank_transactions t where t.import_id = i.id) as rows
       from bank_imports i where i.household_id = ?`,
      [householdId],
    );
    expect(rows).toHaveLength(1);
    return rows[0] ?? {};
  };

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Upload', ?, 'x')`,
      [userId, `bank-upload-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'Upload', ?, 'MDL')`,
      [householdId, userId],
    );
  });

  beforeEach(async () => {
    await sql('delete from bank_imports where household_id = ?', [householdId]);
    parse.mockReset();
    imports = new BankImportService(orm.em);
    const em = orm.em.fork();
    service = new BankImportUploadService(
      { parse },
      imports,
      new BankImportPreviewService(
        orm.em,
        new MarketService(em.getRepository(Market), em),
        new BankLinkService(new BillDuplicatesService(em)),
      ),
      new StatementSaver(orm.em, imports, new BankTransactionDedupService()),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await sql('delete from households where id = ?', [householdId]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close();
  });

  it('saves rows and warnings', async () => {
    parse.mockResolvedValue(
      statement(
        [
          operation({
            original_amount: '-2.80',
            original_currency: Currency.EUR,
            fee: '1.50',
          }),
          operation({ amount: '10.00', raw_merchant: 'P2P de intrare' }),
        ],
        [WARNING],
      ),
    );
    const answer = await upload();

    const saved = await state();
    expect(saved).toEqual({
      id: answer.id,
      status: 'pending',
      error_code: null,
      bank: 'maib',
      warnings: [WARNING],
      rows: 2,
    });
    expect(answer).toMatchObject({
      status: 'pending',
      warnings: [WARNING],
      groups: { new: { count: 1 }, skipped: { count: 1 } },
    });
    const fingerprint = expect.stringMatching(/^[0-9a-f]{64}$/) as string;
    const common = {
      household_id: householdId,
      account_mask: '0000',
      operation_date: '2026-06-05',
      booking_date: '2026-06-07',
      currency: 'MDL',
      balance_after: '99.00',
      raw_description: null,
      fingerprint,
    };
    expect(
      await sql(
        `select household_id, row_index::int, account_mask, operation_date::text, booking_date::text,
                amount, currency, original_amount, original_currency, fee, balance_after,
                raw_merchant, raw_description, fingerprint, type, status
         from bank_transactions where import_id = ? order by row_index`,
        [answer.id],
      ),
    ).toEqual([
      {
        ...common,
        row_index: 0,
        amount: '-55.69',
        original_amount: '-2.80',
        original_currency: 'EUR',
        fee: '1.50',
        raw_merchant: 'LINELLA 222',
        type: 'expense',
        status: 'new',
      },
      {
        ...common,
        row_index: 1,
        amount: '10.00',
        original_amount: null,
        original_currency: null,
        fee: null,
        raw_merchant: 'P2P de intrare',
        type: 'transfer',
        status: 'skipped',
      },
    ]);
  });

  it.each<[string, () => Promise<ParsedStatement>]>([
    ['the reading process dies', () => Promise.reject(new Error('P2P IVAN'))],
    [
      'the rows cannot be saved',
      () =>
        Promise.resolve(
          statement(
            [operation({ amount: '0.00', raw_merchant: 'P2P IVAN' })],
            [WARNING],
          ),
        ),
    ],
  ])('fails the import when %s', async (_name, answer) => {
    const logged = (['log', 'warn', 'error'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockReturnValue(),
    );
    parse.mockImplementation(answer);

    const body = await refusalOf(upload());

    expect(body).toMatchObject({ statusCode: 500 });
    expect(JSON.stringify(body)).not.toContain('IVAN');
    const { id, ...rest } = await state();
    expect(rest).toEqual({
      status: 'failed',
      error_code: 'internal_error',
      bank: null,
      warnings: [],
      rows: 0,
    });
    const lines = JSON.stringify(logged.flatMap(({ mock }) => mock.calls));
    expect(lines).toContain(id);
    expect(lines).not.toContain('IVAN');
  });

  it('still answers 500 when the failure cannot be saved', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
    parse.mockRejectedValue(new Error('P2P IVAN'));
    jest.spyOn(imports, 'markFailed').mockRejectedValue(new Error('IVAN'));
    expect(await refusalOf(upload())).toMatchObject({ statusCode: 500 });
    expect(error).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(error.mock.calls)).not.toContain('IVAN');
  });

  it('keeps the bank of a statement it could not parse', async () => {
    parse.mockRejectedValue(
      new StatementReadError(
        BankImportErrorCode.PARSE_FAILED,
        'No operations',
        BankCode.MAIB,
      ),
    );
    const body = await refusalOf(upload());
    const { id, ...rest } = await state();
    expect(body).toEqual({
      statusCode: 422,
      message: expect.any(String) as string,
      reason: 'parse_failed',
      import_id: id,
    });
    expect(rest).toMatchObject({
      status: 'failed',
      error_code: 'parse_failed',
      bank: 'maib',
    });
  });

  it('drops the result of a cancelled import', async () => {
    parse.mockImplementation(async () => {
      const { id } = await state();
      await imports.cancel(householdId, String(id));
      return statement([operation()], [WARNING]);
    });
    expect(await refusalOf(upload())).toMatchObject({
      statusCode: 409,
      reason: 'not_pending',
      status: 'cancelled',
    });
    expect(await state()).toMatchObject({
      status: 'cancelled',
      warnings: [],
      rows: 0,
    });
  });

  it.each(['read', 'failed'])(
    'reads one file at a time, until the first is %s',
    async (outcome) => {
      const first = deferred<ParsedStatement>();
      const started = deferred<undefined>();
      parse.mockImplementationOnce(() => {
        started.resolve(undefined);
        return first.promise;
      });
      const running = upload();
      await started.promise;

      expect(await refusalOf(upload())).toMatchObject({
        statusCode: 503,
        reason: 'busy',
      });
      expect(await state()).toMatchObject({ status: 'processing' });

      if (outcome === 'read') {
        first.resolve(statement([]));
        await running;
      } else {
        first.reject(
          new StatementReadError(
            BankImportErrorCode.UNSUPPORTED_FILE,
            'Not a statement',
            null,
          ),
        );
        await refusalOf(running);
      }
      parse.mockResolvedValue(statement([operation()]));
      await expect(upload()).resolves.toMatchObject({ status: 'pending' });
    },
  );
});
