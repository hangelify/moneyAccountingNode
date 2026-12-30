import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  TestUser,
} from './utils/app';
import { BankImportsClient } from './utils/bank-imports';
import type { BankImportPreviewDto } from '../src/modules/bank-import';

const EMPTY = { count: 0, sum_out: '0.00', sum_in: '0.00', rows: [] };

// The preview of a pending statement (HAN-78). Imports and their rows are
// inserted with SQL; bank-import-upload.e2e-spec.ts uploads real files.
describe('Bank import preview (e2e)', () => {
  let app: NestExpressApplication;
  let imports: BankImportsClient;
  let user: TestUser;

  const preview = async (id: string): Promise<BankImportPreviewDto> =>
    (await imports.send('get', `/${id}/preview`, user).expect(200))
      .body as BankImportPreviewDto;

  beforeAll(async () => {
    app = await createTestApp();
    imports = new BankImportsClient(app);
  });

  beforeEach(async () => {
    resetThrottling(app);
    user = await registerUser(app, 'preview');
  });

  afterAll(async () => {
    await app.close();
  });

  it('shows the import, its warnings and its rows', async () => {
    const warnings = [
      { kind: 'unread_row', page: 3, text: '2026-06-05 LINELLA' },
      {
        kind: 'total_mismatch',
        total: 'out',
        expected: '100.00',
        actual: '55.69',
      },
      { kind: 'total_missing', total: 'in' },
    ];
    const id = await imports.addImport(user.householdId, {
      warnings: JSON.stringify(warnings),
    });
    const received = await imports.addRow(user.householdId, id, 1, {
      amount: '10.00',
      type: 'transfer',
      status: 'skipped',
      raw_merchant: 'P2P de intrare',
    });
    const bought = await imports.addRow(user.householdId, id, 0, {
      account_mask: '0000',
      booking_date: '2026-06-07',
      amount: '-831.16',
      original_amount: '-40.70',
      original_currency: 'EUR',
      fee: '1.50',
      balance_after: '99.00',
      raw_description: 'private',
    });

    const {
      currency,
      warnings: shown,
      groups,
      unasked_shops,
      ...head
    } = await preview(id);

    expect([head]).toEqual(
      (await imports.send('get', '', user).expect(200)).body,
    );
    expect(currency).toBe('MDL');
    expect(unasked_shops).toBe(1);
    expect(shown).toEqual(warnings);
    const transfer = { count: 1, sum_out: '0.00', sum_in: '10.00' };
    expect(groups).toEqual({
      new: {
        count: 1,
        sum_out: '-831.16',
        sum_in: '0.00',
        rows: [
          {
            id: bought,
            type: 'expense',
            operation_date: '2026-06-05',
            booking_date: '2026-06-07',
            amount: '-831.16',
            currency: 'MDL',
            original_amount: '-40.70',
            original_currency: 'EUR',
            merchant: 'Linella',
            category: null,
            candidate_bill: null,
          },
        ],
      },
      linked: EMPTY,
      maybe_linked: EMPTY,
      already_imported: EMPTY,
      skipped: {
        ...transfer,
        rows: [
          {
            id: received,
            type: 'transfer',
            operation_date: '2026-06-05',
            booking_date: null,
            amount: '10.00',
            currency: 'MDL',
            original_amount: null,
            original_currency: null,
            merchant: 'P2P de intrare',
            category: null,
            candidate_bill: null,
          },
        ],
        by_type: [{ type: 'transfer', ...transfer }],
      },
    });
  });

  it('names a shop and its category as the household does', async () => {
    const category = await imports.insert('categories', {
      household_id: user.householdId,
      name: 'Preview food',
    });
    await imports.insert('markets', {
      household_id: user.householdId,
      name: 'LINELLA',
      category_id: category,
      category_source: 'user',
      category_set_at: '2026-06-01T00:00:00Z',
    });
    const id = await imports.addImport(user.householdId);
    await imports.addRow(user.householdId, id, 0);
    expect((await preview(id)).groups.new.rows).toMatchObject([
      {
        merchant: 'LINELLA',
        category: {
          category_id: category,
          sub_category_id: null,
          source: 'user',
          confidence: null,
        },
      },
    ]);
  });

  describe('a category suggested by the AI (HAN-79)', () => {
    const addCategory = (name = 'Preview food'): Promise<string> =>
      imports.insert('categories', { household_id: user.householdId, name });

    it('counts the shops the AI was not asked about', async () => {
      const id = await imports.addImport(user.householdId);
      const rows = [
        await imports.addRow(user.householdId, id, 0),
        await imports.addRow(user.householdId, id, 1, {
          raw_merchant: 'LINELLA 35',
        }),
      ];
      expect((await preview(id)).unasked_shops).toBe(1);
      for (const row of rows) {
        await imports.sql(
          'update bank_transactions set category_confidence = 0 where id = ?',
          [row],
        );
      }
      expect((await preview(id)).unasked_shops).toBe(0);
    });

    it('does not count a shop with a category', async () => {
      await imports.insert('markets', {
        household_id: user.householdId,
        name: 'Linella',
        category_id: await addCategory(),
        category_source: 'ai',
        category_set_at: '2026-06-01T00:00:00Z',
      });
      const id = await imports.addImport(user.householdId);
      await imports.addRow(user.householdId, id, 0);
      expect((await preview(id)).unasked_shops).toBe(0);
    });

    it('counts nothing in a budget without categories', async () => {
      await imports.sql(
        'update categories set deleted_at = now() where household_id = ?',
        [user.householdId],
      );
      const id = await imports.addImport(user.householdId);
      await imports.addRow(user.householdId, id, 0);
      expect((await preview(id)).unasked_shops).toBe(0);
    });

    it('shows a suggestion while its category is live', async () => {
      const category = await addCategory();
      const id = await imports.addImport(user.householdId);
      await imports.addRow(user.householdId, id, 0, {
        category_id: category,
        category_confidence: '0.8',
      });
      const shown = async (): Promise<unknown> =>
        (await preview(id)).groups.new.rows[0]?.category;

      expect(await shown()).toEqual({
        category_id: category,
        sub_category_id: null,
        source: 'ai',
        confidence: 0.8,
      });
      await imports.sql(
        'update categories set deleted_at = now() where id = ?',
        [category],
      );
      expect(await shown()).toBeNull();
    });
  });

  it('keeps the order of the statement', async () => {
    const id = await imports.addImport(user.householdId);
    for (const [index, amount] of [
      [2, '-3.00'],
      [0, '-1.00'],
      [1, '-2.00'],
    ] as const) {
      await imports.addRow(user.householdId, id, index, { amount });
    }
    const { rows } = (await preview(id)).groups.new;
    expect(rows.map(({ amount }) => amount)).toEqual([
      '-1.00',
      '-2.00',
      '-3.00',
    ]);
  });

  it('shows a statement of an empty period', async () => {
    const id = await imports.addImport(user.householdId);
    expect(await preview(id)).toMatchObject({
      total: 0,
      currency: null,
      warnings: [],
      unasked_shops: 0,
      groups: {
        new: EMPTY,
        linked: EMPTY,
        maybe_linked: EMPTY,
        already_imported: EMPTY,
        skipped: { ...EMPTY, by_type: [] },
      },
    });
  });

  it.each([
    { status: 'processing', bank: null },
    { status: 'confirmed', confirmed_at: '2026-12-03T11:00:00Z' },
    { status: 'cancelled' },
    { status: 'failed', bank: null, error_code: 'unsupported_file' },
  ])('has none for $status', async (row) => {
    const id = await imports.addImport(user.householdId, row);
    const res = await imports.send('get', `/${id}/preview`, user).expect(409);
    expect(res.body).toEqual({
      statusCode: 409,
      message: expect.any(String) as string,
      reason: 'not_pending',
      status: row.status,
    });
  });

  it('is only for members, inside their household', async () => {
    const id = await imports.addImport(user.householdId);
    const other = await registerUser(app, 'other');
    const path = `/${id}/preview`;

    await request(app.getHttpServer())
      .get(`/households/${user.householdId}/bank-imports${path}`)
      .expect(401);
    await imports.send('get', path, other, user.householdId).expect(403);
    await imports.join(user, other.householdId);
    await imports.send('get', path, user, other.householdId).expect(404);
    await imports.send('get', '/not-a-uuid/preview', user).expect(400);
  });
});
