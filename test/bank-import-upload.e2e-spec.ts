import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PDFDocument } from 'pdf-lib';
import request from 'supertest';
import type { Test } from 'supertest';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  TestUser,
} from './utils/app';
import { BankImportsClient } from './utils/bank-imports';
import type {
  BankImportDto,
  BankImportPreviewDto,
} from '../src/modules/bank-import';

const JUNE = readFileSync(
  join(__dirname, 'fixtures/bank-statements/maib/2026-06-01_2026-11-30.pdf'),
);
/** Another file with the same content. */
const JUNE_AGAIN = Buffer.concat([JUNE, Buffer.from('\n% again\n')]);
const MAX_BYTES = 5 * 1024 * 1024;

const EMPTY = { count: 0, sum_out: '0.00', sum_in: '0.00', rows: [] };

async function foreignPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]).drawText('Invoice 42', { x: 40, y: 800, size: 9 });
  return Buffer.from(await doc.save());
}

// Real files, read by the real worker (HAN-78).
describe('Bank statement upload (e2e)', () => {
  let app: NestExpressApplication;
  let imports: BankImportsClient;
  let user: TestUser;

  const upload = (
    file: Buffer,
    { as = user, hid = user.householdId, field = 'file' } = {},
  ): Test =>
    imports.send('post', '', as, hid).attach(field, file, 'statement.pdf');

  const uploaded = async (file: Buffer): Promise<BankImportPreviewDto> =>
    (await upload(file).expect(201)).body as BankImportPreviewDto;

  const list = async (): Promise<BankImportDto[]> =>
    (await imports.send('get', '', user).expect(200)).body as BankImportDto[];

  beforeAll(async () => {
    app = await createTestApp();
    imports = new BankImportsClient(app);
  });

  beforeEach(async () => {
    resetThrottling(app);
    user = await registerUser(app, 'upload');
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers with the preview', async () => {
    const answer = await uploaded(JUNE);

    expect(answer).toMatchObject({
      status: 'pending',
      bank: 'maib',
      format: 'pdf',
      error_code: null,
      currency: 'MDL',
      warnings: [],
      total: 420,
      created_by: { first_name: 'upload' },
    });
    const { groups } = answer;
    expect(groups.new).toMatchObject({
      count: 366,
      sum_out: '-193787.07',
      sum_in: '0.00',
    });
    expect(groups.new.rows).toHaveLength(366);
    expect(groups.skipped).toMatchObject({
      count: 54,
      sum_out: '-72259.50',
      sum_in: '266043.65',
    });
    expect(groups.skipped.by_type).toEqual([
      { type: 'income', count: 4, sum_out: '0.00', sum_in: '607.65' },
      {
        type: 'transfer',
        count: 48,
        sum_out: '-67254.50',
        sum_in: '264936.00',
      },
      {
        type: 'cash_withdrawal',
        count: 1,
        sum_out: '-5005.00',
        sum_in: '0.00',
      },
      { type: 'refund', count: 1, sum_out: '0.00', sum_in: '500.00' },
    ]);
    expect(groups).toMatchObject({
      linked: EMPTY,
      maybe_linked: EMPTY,
      already_imported: EMPTY,
    });

    // Printed as LINELLA 222.
    expect(groups.new.rows).toContainEqual(
      expect.objectContaining({
        operation_date: '2026-09-22',
        amount: '-87.58',
        type: 'expense',
        merchant: 'Linella',
      }),
    );
    expect(groups.new.rows).toContainEqual(
      expect.objectContaining({
        operation_date: '2026-07-05',
        amount: '-354.72',
        original_amount: '-17.37',
        original_currency: 'EUR',
      }),
    );

    const again = await imports
      .send('get', `/${answer.id}/preview`, user)
      .expect(200);
    expect(again.body).toEqual(answer);
  });

  it('refuses the same file', async () => {
    const { id } = await uploaded(JUNE);
    const res = await upload(JUNE).expect(409);
    expect(res.body).toEqual({
      statusCode: 409,
      message: expect.any(String) as string,
      reason: 'file_already_imported',
      import_id: id,
      status: 'pending',
    });
    expect(await list()).toHaveLength(1);
  });

  it('recognizes an overlapping statement', async () => {
    const first = await uploaded(JUNE);
    await imports.sql(
      `update bank_imports set status = 'confirmed', confirmed_at = now() where id = ?`,
      [first.id],
    );
    await imports.sql(
      `delete from bank_transactions where import_id = ? and operation_date >= '2026-09-01'`,
      [first.id],
    );

    const { groups } = await uploaded(JUNE_AGAIN);
    expect(groups.already_imported).toMatchObject({
      count: 182,
      sum_out: '-118568.12',
      sum_in: '118914.65',
    });
    expect(groups.new).toMatchObject({
      count: 213,
      sum_out: '-115064.45',
      sum_in: '0.00',
    });
    expect(groups.skipped.count).toBe(25);
  });

  it('does not match a pending statement', async () => {
    await uploaded(JUNE);
    const { groups } = await uploaded(JUNE_AGAIN);
    expect(groups.already_imported).toEqual(EMPTY);
  });

  it('keeps a foreign PDF as a failed import', async () => {
    const file = await foreignPdf();
    const refused = async (): Promise<string> => {
      const { body } = (await upload(file).expect(422)) as {
        body: { import_id: string };
      };
      expect(body).toEqual({
        statusCode: 422,
        message: expect.any(String) as string,
        reason: 'unsupported_file',
        import_id: expect.any(String) as string,
      });
      return body.import_id;
    };

    const first = await refused();
    expect(await list()).toMatchObject([
      {
        id: first,
        status: 'failed',
        error_code: 'unsupported_file',
        bank: null,
        total: 0,
      },
    ]);
    expect(await refused()).not.toBe(first);
  });

  it('reads one file at a time', async () => {
    const answers = await Promise.all([upload(JUNE), upload(JUNE_AGAIN)]);
    const busy = answers.find(({ status }) => status === 503);
    expect(answers.map(({ status }) => status).sort()).toEqual([201, 503]);
    expect(busy?.headers['retry-after']).toBe('5');
    expect(busy?.body).toMatchObject({ statusCode: 503, reason: 'busy' });
    expect(await list()).toHaveLength(1);
  });

  it('refuses a file over 5 MB', async () => {
    await upload(Buffer.alloc(MAX_BYTES + 1)).expect(413);
    expect(await list()).toEqual([]);
  });

  it('needs one file in the field "file"', async () => {
    await imports.send('post', '', user).expect(400);
    await upload(JUNE, { field: 'image' }).expect(400);
    await upload(JUNE).attach('file', JUNE_AGAIN, 'second.pdf').expect(400);
    expect(await list()).toEqual([]);
  });

  it('has a limit of its own', async () => {
    for (let i = 0; i < 10; i++) {
      await imports.send('post', '', user).expect(400);
    }
    await imports.send('post', '', user).expect(429);
    expect(await list()).toEqual([]);
  });

  it('lets only members in', async () => {
    const other = await registerUser(app, 'other');
    await request(app.getHttpServer())
      .post(`/households/${user.householdId}/bank-imports`)
      .expect(401);
    await upload(JUNE, { as: other }).expect(403);
    expect(await list()).toEqual([]);

    await uploaded(JUNE);
    await upload(JUNE, { as: other, hid: other.householdId }).expect(201);
  });
});
