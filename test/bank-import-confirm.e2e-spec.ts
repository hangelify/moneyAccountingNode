import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { MikroORM } from '@mikro-orm/postgresql';
import request from 'supertest';
import type { Test } from 'supertest';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  TestUser,
} from './utils/app';
import { BankImportsClient } from './utils/bank-imports';
import { defined } from '../src/common/testing/defined';
import { BankTransactionDedupService } from '../src/modules/bank-import';
import type {
  BankImportDetailDto,
  BankImportDto,
  BankImportPreviewDto,
} from '../src/modules/bank-import';
import type {
  BillDashboardResponseDto,
  BillDetailResponseDto,
  BillListResponseDto,
  DuplicateSuggestionsResponseDto,
} from '../src/modules/bill';
import { EXCHANGE_RATE_PROVIDER } from '../src/modules/exchange-rate';
import { StubProvider } from '../src/modules/exchange-rate/testing';
import type { HouseholdRevisionDto } from '../src/modules/household';

const JUNE = readFileSync(
  join(__dirname, 'fixtures/bank-statements/maib/2026-06-01_2026-11-30.pdf'),
);

// From a statement to bills over HTTP (HAN-81).
describe('Bank import confirm (e2e)', () => {
  let app: NestExpressApplication;
  let imports: BankImportsClient;
  let user: TestUser;

  const confirm = (
    id: string,
    decisions: unknown = [],
    {
      as = user,
      hid = user.householdId,
      shops,
    }: { as?: TestUser; hid?: string; shops?: unknown } = {},
  ): Test =>
    imports.send('post', `/${id}/confirm`, as, hid).send({ decisions, shops });

  const confirmed = async (
    id: string,
    decisions: unknown = [],
  ): Promise<BankImportDto> =>
    (await confirm(id, decisions).expect(200)).body as BankImportDto;

  const http = (method: 'get' | 'delete', path: string): Test =>
    request(app.getHttpServer())
      [method](`/households/${user.householdId}${path}`)
      .set('Authorization', `Bearer ${user.accessToken}`);

  const read = async <T>(path: string): Promise<T> =>
    (await http('get', path).expect(200)).body as T;

  const bills = (): Promise<BillListResponseDto> => read('/bills?limit=100');

  const upload = async (): Promise<BankImportPreviewDto> =>
    (
      await imports
        .send('post', '', user)
        .attach('file', JUNE, 'statement.pdf')
        .expect(201)
    ).body as BankImportPreviewDto;

  const statusOf = async (id: string): Promise<unknown> =>
    (
      await imports.sql('select status from bank_imports where id = ?', [id])
    )[0]?.['status'];

  /** A pending import of one purchase, LINELLA 222 for 55.69 MDL. */
  const purchase = async (): Promise<{ id: string; row: string }> => {
    const id = await imports.addImport(user.householdId);
    return { id, row: await imports.addRow(user.householdId, id, 0) };
  };

  beforeAll(async () => {
    app = await createTestApp({
      override: (builder) =>
        builder
          .overrideProvider(EXCHANGE_RATE_PROVIDER)
          .useValue(new StubProvider('TEST-CONFIRM')),
    });
    imports = new BankImportsClient(app);
  });

  beforeEach(async () => {
    resetThrottling(app);
    user = await registerUser(app, 'confirm');
  });

  afterAll(async () => {
    await app.close();
  });

  it('turns a statement into bills', async () => {
    const { id } = await upload();

    const first = await confirmed(id);

    expect(first).toMatchObject({
      id,
      status: 'confirmed',
      total: 420,
      counts: { new: 0, created: 366, skipped: 54 },
    });
    expect(first).not.toHaveProperty('warnings');
    const { data, meta } = await bills();
    expect(meta.total).toBe(366);
    expect(new Set(data.map(({ source }) => source))).toEqual(
      new Set(['bank']),
    );
    const { data: july } = await read<BillListResponseDto>(
      '/bills?limit=100&date_from=2026-07-05&date_to=2026-07-05',
    );
    expect(july).toContainEqual(
      expect.objectContaining({ total_amount: 17.37, currency: 'EUR' }),
    );
    await imports.send('get', `/${id}/preview`, user).expect(409);

    expect(await confirmed(id)).toEqual(first);
    expect((await bills()).meta.total).toBe(366);
  });

  it('counts a purchase once in the dashboard', async () => {
    const { id } = await purchase();
    for (let time = 0; time < 2; time++) {
      await confirmed(id);
      const { by_currency } = await read<BillDashboardResponseDto>(
        '/bills/dashboard?type=month&year=2026&month=6',
      );
      expect(by_currency).toHaveLength(1);
      const totals = defined(by_currency[0]).period_totals;
      expect(totals.reduce((sum, { total }) => sum + total, 0)).toBe(55.69);
    }
  });

  it('offers the photo of the same purchase as a duplicate', async () => {
    const market_id = await imports.insert('markets', {
      household_id: user.householdId,
      name: 'Linella',
    });
    const photo = await imports.insert('bills', {
      household_id: user.householdId,
      market_id,
      amount: '55.69',
      currency: 'MDL',
      bill_date: '2026-06-05',
      status: 'confirmed',
      source: 'photo',
    });
    const { id, row } = await purchase();
    await confirmed(id, [{ transaction_id: row, action: 'create' }]);

    const { pairs } = await read<DuplicateSuggestionsResponseDto>(
      '/bills/duplicate-suggestions',
    );
    expect(pairs).toHaveLength(1);
    const { bill, other, match } = defined(pairs[0]);
    expect(match).toBe('strong');
    expect([bill.id, other.id]).toContain(photo);
  });

  /** The preview of a new statement that has the operation of `row` again. */
  const nextWith = async (row: string): Promise<BankImportPreviewDto> => {
    const id = await imports.addImport(user.householdId);
    const [found] = await imports.sql(
      'select fingerprint from bank_transactions where id = ?',
      [row],
    );
    await imports.addRow(user.householdId, id, 0, defined(found));
    await app
      .get(MikroORM)
      .em.fork()
      .transactional((tx) =>
        app.get(BankTransactionDedupService).markAlreadyImported(tx, id),
      );
    return read(`/bank-imports/${id}/preview`);
  };

  /** A receipt of `purchase`, in the budget already. */
  const addPhoto = (over = {}): Promise<string> =>
    imports.insert('bills', {
      household_id: user.householdId,
      market_name_raw: 'Linella',
      amount: '55.69',
      currency: 'MDL',
      bill_date: '2026-06-05',
      status: 'confirmed',
      source: 'photo',
      ...over,
    });

  it('counts a purchase with a receipt once (HAN-288)', async () => {
    const photo = await addPhoto();
    const { id, row } = await purchase();
    const { groups } = await read<BankImportPreviewDto>(
      `/bank-imports/${id}/preview`,
    );
    expect(groups.linked.rows).toMatchObject([
      { id: row, candidate_bill: { id: photo } },
    ]);
    const before = await read<HouseholdRevisionDto>('/revision');

    expect((await confirmed(id)).counts).toMatchObject({
      linked: 1,
      created: 0,
    });

    const { by_currency } = await read<BillDashboardResponseDto>(
      '/bills/dashboard?type=month&year=2026&month=6',
    );
    const totals = by_currency.flatMap(({ period_totals }) => period_totals);
    expect(totals.reduce((sum, { total }) => sum + total, 0)).toBe(55.69);
    expect(
      (await read<BillDetailResponseDto>(`/bills/${photo}`)).bank_transaction,
    ).toMatchObject({ amount: '-55.69', raw_merchant: 'LINELLA 222' });
    expect(
      (await read<HouseholdRevisionDto>('/revision')).revision,
    ).toBeGreaterThan(before.revision);
  });

  it('knows a linked operation in the next statement (HAN-288)', async () => {
    await addPhoto();
    const { id, row } = await purchase();
    expect((await confirmed(id)).counts.linked).toBe(1);
    const { groups } = await nextWith(row);
    expect(groups.already_imported.count).toBe(1);
    expect(groups.linked.count).toBe(0);
  });

  it('lets the operation go with the linked bill (HAN-288)', async () => {
    const photo = await addPhoto();
    const { id } = await purchase();
    expect((await confirmed(id)).counts.linked).toBe(1);

    await http('delete', `/bills/${photo}`).expect(204);

    expect((await confirmed(id)).counts).toMatchObject({
      linked: 0,
      skipped_by_user: 1,
    });
  });

  describe('a decision about a bill (HAN-288)', () => {
    /** A bill that a purchase of LINELA 5 only may be: another shop. */
    const doubtful = async (): Promise<{
      photo: string;
      id: string;
      row: string;
    }> => {
      const market_id = await imports.insert('markets', {
        household_id: user.householdId,
        name: 'Casa',
      });
      const photo = await addPhoto({ market_id, market_name_raw: null });
      const id = await imports.addImport(user.householdId);
      const row = await imports.addRow(user.householdId, id, 0, {
        raw_merchant: 'LINELA 5',
      });
      return { photo, id, row };
    };

    it('recognises the shop of a linked bill in the next statement', async () => {
      const { photo, id, row } = await doubtful();
      const { groups } = await read<BankImportPreviewDto>(
        `/bank-imports/${id}/preview`,
      );
      expect(groups.maybe_linked.rows).toMatchObject([
        { id: row, candidate_bill: { id: photo } },
      ]);
      await confirmed(id, [
        { transaction_id: row, action: 'link', bill_id: photo },
      ]);

      const next = await imports.addImport(user.householdId);
      await imports.addRow(user.householdId, next, 0, {
        raw_merchant: 'LINELA 5',
        amount: '-7.00',
      });
      const preview = await read<BankImportPreviewDto>(
        `/bank-imports/${next}/preview`,
      );
      expect(preview.unknown_shops).toEqual([]);
      expect(preview.groups.new.rows).toMatchObject([{ merchant: 'Casa' }]);
    });

    it('does not offer a refused bill again', async () => {
      const photo = await addPhoto();
      const { id, row } = await purchase();
      await confirmed(id, [
        { transaction_id: row, action: 'create', refused_bill_id: photo },
      ]);
      expect((await bills()).meta.total).toBe(2);
      expect(
        (
          await read<DuplicateSuggestionsResponseDto>(
            '/bills/duplicate-suggestions',
          )
        ).pairs,
      ).toEqual([]);
      const { groups } = await nextWith(row);
      expect(groups.already_imported.count).toBe(1);
      expect(groups.linked.count).toBe(0);
    });

    it('makes the bank expense the main one', async () => {
      const photo = await addPhoto({ amount: '50.00' });
      const { id, row } = await purchase();
      expect(
        (
          await confirmed(id, [
            {
              transaction_id: row,
              action: 'link',
              bill_id: photo,
              main: 'bank',
            },
          ])
        ).counts,
      ).toMatchObject({ created: 1, linked: 0 });

      const receipt = await read<BillDetailResponseDto>(`/bills/${photo}`);
      expect(receipt).toMatchObject({
        status: 'duplicate',
        duplicate_of: { total_amount: 55.69 },
      });
      const { by_currency } = await read<BillDashboardResponseDto>(
        '/bills/dashboard?type=month&year=2026&month=6',
      );
      const totals = by_currency.flatMap(({ period_totals }) => period_totals);
      expect(totals.reduce((sum, { total }) => sum + total, 0)).toBe(55.69);
    });

    it('lists a bad link among the errors', async () => {
      const { id, row } = await purchase();
      const res = await confirm(id, [
        { transaction_id: row, action: 'link', bill_id: randomUUID() },
      ]).expect(400);
      expect(res.body).toMatchObject({
        errors: [{ index: 0, field: 'bill_id' }],
      });
      expect(await statusOf(id)).toBe('pending');
    });

    it('documents links', () => {
      const { components } = SwaggerModule.createDocument(
        app,
        new DocumentBuilder().build(),
      );
      expect(components?.schemas?.['ImportDecisionDto']).toMatchObject({
        properties: {
          action: { enum: ['create', 'skip', 'restore', 'link'] },
          bill_id: { format: 'uuid' },
          main: { enum: ['bill', 'bank'] },
          refused_bill_id: { format: 'uuid' },
        },
        required: ['transaction_id', 'action'],
      });
    });
  });

  it('shows the operation behind a restored transfer', async () => {
    const id = await imports.addImport(user.householdId);
    const row = await imports.addRow(user.householdId, id, 0, {
      type: 'transfer',
      status: 'skipped',
      raw_merchant: 'P2P IVAN',
    });
    await confirmed(id, [
      { transaction_id: row, action: 'restore', name: ' Аренда ' },
    ]);

    const { data } = await bills();
    expect(data).toHaveLength(1);
    const bill = await read<BillDetailResponseDto>(
      `/bills/${defined(data[0]).id}`,
    );
    expect(bill).toMatchObject({
      description: 'Аренда',
      bank_transaction: { raw_merchant: null, amount: '-55.69' },
    });
    expect(bill.market ?? null).toBeNull();
    expect(JSON.stringify(bill)).not.toContain('IVAN');
  });

  it('takes a decision for every row', async () => {
    const { id, groups } = await upload();
    const household_id = user.householdId;
    const category_id = await imports.insert('categories', {
      household_id,
      name: 'Confirm food',
    });
    const group_id = await imports.insert('category_groups', {
      household_id,
      name: 'Confirm pets',
    });
    const decisions = groups.new.rows.map((row) => {
      const cents = Math.round(
        Math.abs(Number(row.original_amount ?? row.amount)) * 100,
      );
      return {
        transaction_id: row.id,
        action: 'create',
        split: [1, cents - 1].map((part) => ({
          category_id,
          group_id,
          amount: part / 100,
        })),
      };
    });
    expect(JSON.stringify({ decisions }).length).toBeGreaterThan(100_000);

    expect((await confirmed(id, decisions)).counts.created).toBe(366);
  });

  it('refuses a body over 1 MB', async () => {
    const { id } = await purchase();
    const res = await confirm(id, 'x'.repeat(1024 * 1024)).expect(413);
    expect(res.body).toMatchObject({ statusCode: 413 });
    expect(await statusOf(id)).toBe('pending');
  });

  it('lists every bad row', async () => {
    const { id, row } = await purchase();
    const res = await confirm(id, [
      { transaction_id: randomUUID(), action: 'skip' },
      { transaction_id: row, action: 'create', category_id: randomUUID() },
    ]).expect(400);
    expect(res.body).toEqual({
      statusCode: 400,
      message: expect.any(String) as string,
      errors: [
        {
          index: 0,
          field: 'transaction_id',
          message: expect.any(String) as string,
        },
        {
          index: 1,
          field: 'category_id',
          message: expect.any(String) as string,
        },
      ],
    });
  });

  it('refuses a malformed decision', async () => {
    const { id, row } = await purchase();
    const res = await confirm(id, [
      { transaction_id: row, action: 'merge' },
    ]).expect(400);
    expect((res.body as { message: unknown }).message).toEqual([
      expect.stringContaining('decisions.0.action'),
    ]);
  });

  describe('similar shops (HAN-297)', () => {
    const addMarket = (
      name: string,
      household_id = user.householdId,
    ): Promise<string> => imports.insert('markets', { household_id, name });

    /** A pending import of one purchase, with its preview. */
    const bought = async (
      raw_merchant: string,
    ): Promise<{ id: string; row: string; preview: BankImportPreviewDto }> => {
      const id = await imports.addImport(user.householdId);
      const row = await imports.addRow(user.householdId, id, 0, {
        raw_merchant,
      });
      return { id, row, preview: await read(`/bank-imports/${id}/preview`) };
    };

    const marketNames = async (): Promise<unknown[]> =>
      (await read<{ name: string }[]>('/markets'))
        .map(({ name }) => name)
        .toSorted();

    it('remembers a chosen shop for the next statement', async () => {
      const linella = await addMarket('Linella');
      const june = await bought('LINELA 5');
      const [shop] = june.preview.unknown_shops;
      expect(shop?.similar).toMatchObject([{ market_id: linella }]);

      await confirm(june.id, [], {
        shops: [
          {
            transaction_id: shop?.row_ids[0],
            market_id: shop?.similar[0]?.market_id,
          },
        ],
      }).expect(200);

      const { preview } = await bought('LINELA 9');
      expect(preview.unknown_shops).toEqual([]);
      expect(preview.groups.new.rows).toMatchObject([{ merchant: 'Linella' }]);
      expect(await marketNames()).toEqual(['Linella']);
    });

    it('keeps two pharmacies apart', async () => {
      await addMarket('Farmacia Familiei');
      const { id, preview } = await bought('FARMACIA FELICIA 3');
      expect(preview.unknown_shops).toMatchObject([{ similar: [] }]);

      await confirmed(id);

      expect(await marketNames()).toEqual(['Farmacia Familiei', 'Felicia']);
    });

    it('refuses a shop of another household', async () => {
      const other = await registerUser(app, 'other');
      const market_id = await addMarket('Linella', other.householdId);
      const { id, row } = await bought('LINELA 5');

      const res = await confirm(id, [], {
        shops: [{ transaction_id: row, market_id }],
      }).expect(400);

      expect(res.body).toMatchObject({
        errors: [{ index: 0, field: 'shops.market_id' }],
      });
      expect(await statusOf(id)).toBe('pending');
    });

    it('refuses a malformed choice', async () => {
      const { id, row } = await purchase();
      const res = await confirm(id, [], {
        shops: [{ transaction_id: row, market_id: 'x' }],
      }).expect(400);
      expect((res.body as { message: unknown }).message).toEqual([
        expect.stringContaining('shops.0.market_id'),
      ]);
    });

    it('documents the choice', () => {
      const { components } = SwaggerModule.createDocument(
        app,
        new DocumentBuilder().build(),
      );
      expect(components?.schemas?.['ConfirmBankImportDto']).toMatchObject({
        properties: {
          shops: {
            type: 'array',
            items: { $ref: '#/components/schemas/ImportShopDto' },
          },
        },
        required: ['decisions'],
      });
      expect(components?.schemas?.['BankImportPreviewDto']).toMatchObject({
        properties: {
          unknown_shops: {
            type: 'array',
            items: { $ref: '#/components/schemas/UnknownShopDto' },
          },
        },
        required: expect.arrayContaining(['unknown_shops']) as string[],
      });
    });
  });

  it('does not bring a deleted bill back', async () => {
    const { id } = await purchase();
    await confirmed(id);
    const { data } = await bills();
    await http('delete', `/bills/${defined(data[0]).id}`).expect(204);

    expect((await confirmed(id)).counts).toMatchObject({
      created: 0,
      skipped_by_user: 1,
    });
    expect((await bills()).data).toEqual([]);
  });

  it('lets any member confirm', async () => {
    const { id } = await purchase();
    const member = await registerUser(app, 'member');
    await request(app.getHttpServer())
      .post(`/households/${user.householdId}/bank-imports/${id}/confirm`)
      .send({ decisions: [] })
      .expect(401);
    await confirm(id, [], { as: member }).expect(403);
    await imports.join(user, member.householdId);
    await confirm(id, [], { hid: member.householdId }).expect(404);
    expect(await statusOf(id)).toBe('pending');

    await imports.join(member, user.householdId);
    await confirm(id, [], { as: member }).expect(200);
  });

  it('raises the budget revision', async () => {
    const { id } = await purchase();
    const before = await read<HouseholdRevisionDto>('/revision');
    await confirmed(id);
    const after = await read<HouseholdRevisionDto>('/revision');
    expect(after.revision).toBeGreaterThan(before.revision);
  });

  it('keeps the warnings of a confirmed import', async () => {
    const warnings = [{ kind: 'unread_row', page: 3, text: '2026-06-05 X' }];
    const id = await imports.addImport(user.householdId, {
      warnings: JSON.stringify(warnings),
    });
    await confirmed(id);
    expect(
      (await read<BankImportDetailDto>(`/bank-imports/${id}`)).warnings,
    ).toEqual(warnings);
  });
});
