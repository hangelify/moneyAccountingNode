// First: turns the batch on before AppModule is imported.
import './setup/enable-bill-batch';
import { createHash, randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import type { Test } from 'supertest';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  TestUser,
} from './utils/app';
import { BankImportsClient, type Row } from './utils/bank-imports';
import { defined } from '../src/common/testing/defined';
import type {
  BillBatchResponseDto,
  BillDashboardResponseDto,
  BillDetailResponseDto,
  BillListResponseDto,
  DuplicateSuggestionsResponseDto,
} from '../src/modules/bill';
import { EXCHANGE_RATE_PROVIDER } from '../src/modules/exchange-rate';
import { StubProvider } from '../src/modules/exchange-rate/testing';

const newHash = (): string =>
  createHash('sha256').update(randomUUID()).digest('hex');

// A photo confirmed after the bank statement, over HTTP (HAN-83).
describe('A photo replaces a bank expense (e2e)', () => {
  let app: NestExpressApplication;
  let imports: BankImportsClient;
  let user: TestUser;

  const http = (
    method: 'get' | 'post' | 'delete',
    path: string,
    { as = user, hid = user.householdId } = {},
  ): Test =>
    request(app.getHttpServer())
      [method](`/households/${hid}${path}`)
      .set('Authorization', `Bearer ${as.accessToken}`);

  const read = async <T>(path: string): Promise<T> =>
    (await http('get', path).expect(200)).body as T;

  /** Imports and confirms a statement of one purchase. */
  const statement = async (
    row: Row = {},
    owner = user,
  ): Promise<{ row: string; bill: string }> => {
    const { householdId } = owner;
    const id = await imports.addImport(householdId);
    const rowId = await imports.addRow(householdId, id, 0, row);
    await imports
      .send('post', `/${id}/confirm`, owner)
      .send({ decisions: [] })
      .expect(200);
    const [saved] = await imports.sql(
      'select bill_id from bank_transactions where id = ?',
      [rowId],
    );
    return { row: rowId, bill: defined(saved)['bill_id'] as string };
  };

  const addDraft = (): Promise<string> =>
    imports.insert('bills', {
      household_id: user.householdId,
      market_name_raw: 'LINELLA SRL',
      amount: '55.69',
      currency: 'MDL',
      bill_date: '2026-06-05',
      status: 'draft',
      source: 'photo',
    });

  const purchase = {
    new_market: { name: 'Linella' },
    bill_date: '2026-06-05',
    currency: 'MDL',
    total_amount: 55.69,
  };

  const confirm = (
    draft: string,
    over: Row = {},
    options?: { as?: TestUser; hid?: string },
  ): Test => {
    const body = { ...purchase, ...over };
    return http('post', `/bills/${draft}/confirm`, options).send({
      ...body,
      items: [
        { raw_name: 'Bread', product_count: 1, amount: body.total_amount },
      ],
    });
  };

  const detail = (res: { body: unknown }): BillDetailResponseDto =>
    res.body as BillDetailResponseDto;

  const spent = async (): Promise<number> => {
    const { by_currency } = await read<BillDashboardResponseDto>(
      '/bills/dashboard?type=month&year=2026&month=6',
    );
    return by_currency
      .flatMap(({ period_totals }) => period_totals)
      .reduce((sum, { total }) => sum + total, 0);
  };

  const revision = async (): Promise<number> =>
    (await read<{ revision: number }>('/revision')).revision;

  const suggestions = async (): Promise<
    DuplicateSuggestionsResponseDto['pairs']
  > =>
    (
      await read<DuplicateSuggestionsResponseDto>(
        '/bills/duplicate-suggestions',
      )
    ).pairs;

  /** What a new statement with the same operation makes of it. */
  const uploadedAgain = async (row: string): Promise<unknown> => {
    const [same] = await imports.sql(
      'select fingerprint from bank_transactions where id = ?',
      [row],
    );
    const id = await imports.addImport(user.householdId);
    const again = await imports.addRow(user.householdId, id, 0, same);
    await imports
      .send('post', `/${id}/confirm`, user)
      .send({ decisions: [] })
      .expect(200);
    const [saved] = await imports.sql(
      'select status from bank_transactions where id = ?',
      [again],
    );
    return defined(saved)['status'];
  };

  beforeAll(async () => {
    app = await createTestApp({
      override: (builder) =>
        builder
          .overrideProvider(EXCHANGE_RATE_PROVIDER)
          .useValue(new StubProvider('TEST-REPLACE')),
    });
    imports = new BankImportsClient(app);
  });

  beforeEach(async () => {
    resetThrottling(app);
    user = await registerUser(app, 'replace');
  });

  afterAll(async () => {
    await app.close();
  });

  it('counts a purchase once', async () => {
    const { bill } = await statement();
    const draft = await addDraft();
    expect(await spent()).toBe(55.69);
    const before = await revision();

    const answer = detail(await confirm(draft).expect(200));

    expect(answer).toMatchObject({
      status: 'confirmed',
      replaced_bill: { id: bill, source: 'bank', total_amount: 55.69 },
      bank_transaction: { linked: false, raw_merchant: 'LINELLA 222' },
    });
    expect(await spent()).toBe(55.69);
    const { data } = await read<BillListResponseDto>('/bills');
    expect(data.map(({ id }) => id)).toEqual([draft]);
    expect(await revision()).toBeGreaterThan(before);
    await confirm(draft).expect(409);
  });

  it('gives everything back', async () => {
    const { bill, row } = await statement();
    const draft = await addDraft();
    await confirm(draft).expect(200);

    const undone = detail(
      await http('post', `/bills/${bill}/unmark-duplicate`).expect(200),
    );

    expect(undone).toMatchObject({ id: bill, status: 'confirmed' });
    expect(await spent()).toBeCloseTo(111.38);
    expect(await suggestions()).toEqual([]);
    expect(await uploadedAgain(row)).toBe('already_imported');
  });

  it('counts the expense again after a delete of the photo', async () => {
    const { bill, row } = await statement();
    const draft = await addDraft();
    await confirm(draft).expect(200);
    await http('delete', `/bills/${draft}`).expect(204);
    expect(await spent()).toBe(55.69);
    const { data } = await read<BillListResponseDto>('/bills');
    expect(data.map(({ id }) => id)).toEqual([bill]);
    expect(await uploadedAgain(row)).toBe('already_imported');
  });

  it('works for the photos of a batch', async () => {
    const bread = await statement();
    const milk = await statement({ amount: '-20.00' });
    const drafts = [await addDraft(), await addDraft()];
    const batch = await imports.insert('bill_batches', {
      household_id: user.householdId,
      total: 2,
    });
    for (const [position, bill_id] of drafts.entries()) {
      await imports.insert('bill_batch_items', {
        batch_id: batch,
        position,
        image_key: `photo-${String(position)}`,
        image_sha256: newHash(),
        status: 'done',
        bill_id,
      });
    }
    const [first, second] = [defined(drafts[0]), defined(drafts[1])];

    const answers = [
      detail(await confirm(first).expect(200)),
      detail(await confirm(second, { total_amount: 20 }).expect(200)),
    ];

    expect(answers.map(({ replaced_bill }) => replaced_bill?.id)).toEqual([
      bread.bill,
      milk.bill,
    ]);
    const { items } = await read<BillBatchResponseDto>(
      `/bill-batches/${batch}`,
    );
    expect(items.map(({ bill_status }) => bill_status)).toEqual([
      'confirmed',
      'confirmed',
    ]);
  });

  it('only suggests a manual bill', async () => {
    const { bill } = await statement();
    const category_id = await imports.insert('categories', {
      household_id: user.householdId,
      name: 'Bread and milk',
    });
    const created = detail(
      await http('post', '/bills')
        .send({
          bill_date: '2026-06-06',
          currency: 'MDL',
          total_amount: 55.69,
          items: [{ category_id, product_count: 1, amount: 55.69 }],
        })
        .expect(201),
    );
    expect(created.replaced_bill).toBeNull();
    expect(created.possible_duplicates).toMatchObject([
      { id: bill, source: 'bank', match: 'weak' },
    ]);
    expect(await spent()).toBeCloseTo(111.38);
    const pairs = await suggestions();
    expect(pairs).toMatchObject([
      { match: 'weak', reasons: ['same_amount', 'unknown_market'] },
    ]);
  });

  it('takes the named expense', async () => {
    const { bill } = await statement({ raw_merchant: 'KFC' });
    const draft = await addDraft();
    await confirm(draft, {
      replaces_bill_id: bill,
      duplicate_of_id: bill,
    }).expect(400);
    await confirm(draft, { replaces_bill_id: 'x' }).expect(400);
    const answer = detail(
      await confirm(draft, { replaces_bill_id: bill }).expect(200),
    );
    expect(answer.replaced_bill?.id).toBe(bill);
    expect(await spent()).toBe(55.69);
  });

  it('keeps the budgets apart', async () => {
    const stranger = await registerUser(app, 'stranger');
    const { bill } = await statement({}, stranger);
    const draft = await addDraft();
    await confirm(draft, { replaces_bill_id: bill }).expect(404);
    await confirm(draft, {}, { as: stranger }).expect(403);
    expect(
      detail(await http('get', `/bills/${draft}`).expect(200)).status,
    ).toBe('draft');
  });

  it('documents the fields', () => {
    const { paths, components } = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    const schemas = defined(components?.schemas);
    const dto = schemas['ConfirmBillDto'] as {
      properties: Row;
      required: string[];
    };
    expect(dto.properties['replaces_bill_id']).toMatchObject({
      type: 'string',
      format: 'uuid',
      nullable: true,
    });
    expect(dto.required).not.toContain('replaces_bill_id');
    expect(schemas['BillDetailResponseDto']).toMatchObject({
      properties: { replaced_bill: { nullable: true } },
    });
    const replaced = schemas['ReplacedBillDto'] as { properties: Row };
    expect(Object.keys(replaced.properties).toSorted()).toEqual([
      'bill_date',
      'created_by_name',
      'currency',
      'id',
      'market_name',
      'source',
      'total_amount',
    ]);
    for (const name of ['PossibleDuplicateDto', 'DuplicatePairDto']) {
      expect(schemas[name]).toMatchObject({
        properties: { reasons: { type: 'array' } },
      });
    }
    expect(schemas['PossibleDuplicateDto']).toMatchObject({
      properties: { source: { enum: ['photo', 'manual', 'bank'] } },
      required: expect.arrayContaining(['source']) as string[],
    });
    const described = (path: string): string =>
      JSON.stringify(paths[`/households/{hid}/bills/{id}/${path}`]?.post);
    expect(described('confirm')).toContain('replaces_bill_id');
    expect(
      paths['/households/{hid}/bills/{id}/confirm']?.post?.responses['400'],
    ).toMatchObject({
      description: expect.stringContaining('replaces_bill_id') as string,
    });
    expect(
      JSON.stringify(paths['/households/{hid}/bills']?.post),
    ).not.toContain('replaces_bill_id');
    expect(described('unmark-duplicate')).toContain('not suggested');
  });
});
