import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { MikroORM } from '@mikro-orm/postgresql';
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
      unknown_shops,
      ...head
    } = await preview(id);

    expect([head]).toEqual(
      (await imports.send('get', '', user).expect(200)).body,
    );
    expect(currency).toBe('MDL');
    expect(unasked_shops).toBe(1);
    expect(unknown_shops).toEqual([
      { name: 'Linella', row_ids: [bought], similar: [] },
    ]);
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

  describe('unknown shops (HAN-297)', () => {
    const addMarket = (name: string, over = {}): Promise<string> =>
      imports.insert('markets', {
        household_id: user.householdId,
        name,
        ...over,
      });

    /** A pending import with a purchase of each text; the ids of its rows. */
    const bought = async (
      ...texts: string[]
    ): Promise<{ id: string; rows: string[] }> => {
      const id = await imports.addImport(user.householdId);
      const rows: string[] = [];
      for (const [index, raw_merchant] of texts.entries()) {
        rows.push(
          await imports.addRow(user.householdId, id, index, { raw_merchant }),
        );
      }
      return { id, rows };
    };

    it('offers similar shops, best first', async () => {
      const category = await imports.insert('categories', {
        household_id: user.householdId,
        name: 'Preview food',
      });
      const group = await addMarket('Linela Grup');
      const linella = await addMarket('Linella', {
        category_id: category,
        category_source: 'user',
        category_set_at: '2026-06-01T00:00:00Z',
      });
      await addMarket('Zara');
      const { id, rows } = await bought('LINELA 5');

      const { unknown_shops, groups } = await preview(id);

      expect(unknown_shops).toEqual([
        {
          name: 'Linela',
          row_ids: rows,
          similar: [
            {
              market_id: linella,
              name: 'Linella',
              score: 0.8,
              category: {
                category_id: category,
                sub_category_id: null,
                source: 'user',
                confidence: null,
              },
            },
            {
              market_id: group,
              name: 'Linela Grup',
              score: 0.74,
              category: null,
            },
          ],
        },
      ]);
      // Nothing is chosen for the user.
      expect(groups.new.rows).toMatchObject([
        { merchant: 'Linela', category: null },
      ]);
    });

    it('lists a shop without candidates', async () => {
      const { id, rows } = await bought('LINELA 5');
      expect((await preview(id)).unknown_shops).toEqual([
        { name: 'Linela', row_ids: rows, similar: [] },
      ]);
    });

    it('is empty when every shop is known', async () => {
      await addMarket('Linella');
      const { id } = await bought('LINELLA 222');
      expect((await preview(id)).unknown_shops).toEqual([]);
    });

    it('reads with the same number of queries', async () => {
      await addMarket('Linella');
      const known = await bought('LINELLA 222');
      const one = await bought('Shop A');
      const many = await bought(
        ...Array.from(
          { length: 20 },
          (_, i) => `Shop ${String.fromCharCode(65 + i)}`,
        ),
      );
      const connection = app.get(MikroORM).em.getConnection();
      const queries = async ({ id }: { id: string }): Promise<number> => {
        const execute = jest.spyOn(connection, 'execute');
        try {
          await preview(id);
          return execute.mock.calls.length;
        } finally {
          execute.mockRestore();
        }
      };
      await preview(many.id);

      const forOne = await queries(one);

      expect(await queries(many)).toBe(forOne);
      expect(forOne - (await queries(known))).toBe(1);
    });
  });

  describe('bills of the household (HAN-80)', () => {
    const addBill = (row = {}): Promise<string> =>
      imports.insert('bills', {
        household_id: user.householdId,
        market_name_raw: 'Linella',
        amount: '55.69',
        currency: 'MDL',
        bill_date: '2026-06-05',
        status: 'confirmed',
        source: 'photo',
        ...row,
      });

    const idsOf = ({ rows }: { rows: { id: string }[] }): string[] =>
      rows.map(({ id }) => id);

    it('shows the bills some purchases are already', async () => {
      const photo = await addBill();
      const manual = await addBill({
        source: 'manual',
        amount: '7.00',
        market_name_raw: 'KFC',
      });
      const id = await imports.addImport(user.householdId);
      const add = (index: number, amount: string): Promise<string> =>
        imports.addRow(user.householdId, id, index, { amount });
      const sure = await add(0, '-55.69');
      const doubtful = await add(1, '-7.00');
      const alone = await add(2, '-3.00');

      const { counts, groups } = await preview(id);

      expect(groups.linked).toMatchObject({
        count: 1,
        sum_out: '-55.69',
        rows: [
          {
            id: sure,
            candidate_bill: {
              id: photo,
              bill_date: '2026-06-05',
              total_amount: 55.69,
              currency: 'MDL',
              market_name: 'Linella',
              created_by_name: null,
              source: 'photo',
              reasons: ['same_amount', 'same_market'],
            },
          },
        ],
      });
      expect(groups.maybe_linked).toMatchObject({
        count: 1,
        sum_out: '-7.00',
        rows: [
          {
            id: doubtful,
            candidate_bill: {
              id: manual,
              reasons: ['same_amount', 'other_market'],
            },
          },
        ],
      });
      expect(groups.new).toMatchObject({
        count: 1,
        sum_out: '-3.00',
        rows: [{ id: alone, candidate_bill: null }],
      });
      expect(counts.new).toBe(3);
      expect(
        await imports.sql(
          'select distinct status, bill_id from bank_transactions where import_id = ?',
          [id],
        ),
      ).toEqual([{ status: 'new', bill_id: null }]);
    });

    it('gives one bill to one of two equal purchases', async () => {
      await addBill();
      const id = await imports.addImport(user.householdId);
      const first = await imports.addRow(user.householdId, id, 0);
      const second = await imports.addRow(user.householdId, id, 1);

      const { groups } = await preview(id);

      expect(idsOf(groups.linked)).toEqual([first]);
      expect(idsOf(groups.new)).toEqual([second]);
    });

    it('does not change the unknown shops', async () => {
      const id = await imports.addImport(user.householdId);
      await imports.addRow(user.householdId, id, 0);
      const before = await preview(id);
      expect(before.unasked_shops).toBe(1);

      await addBill();

      const after = await preview(id);
      expect(after.groups.linked.count).toBe(1);
      expect(after.unknown_shops).toEqual(before.unknown_shops);
      expect(after.unasked_shops).toBe(1);
    });

    it('reads with the same number of queries', async () => {
      const connection = app.get(MikroORM).em.getConnection();
      const queries = async (rows: number): Promise<number> => {
        const id = await imports.addImport(user.householdId);
        for (let index = 0; index < rows; index++) {
          await addBill();
          await imports.addRow(user.householdId, id, index);
        }
        const execute = jest.spyOn(connection, 'execute');
        try {
          expect((await preview(id)).groups.linked.count).toBe(rows);
          return execute.mock.calls.length;
        } finally {
          execute.mockRestore();
        }
      };
      await queries(1);
      expect(await queries(20)).toBe(await queries(1));
    });

    it('is documented', () => {
      const { components } = SwaggerModule.createDocument(
        app,
        new DocumentBuilder().build(),
      );
      expect(components?.schemas?.['PreviewRowDto']).toMatchObject({
        properties: {
          candidate_bill: {
            nullable: true,
            allOf: [{ $ref: '#/components/schemas/CandidateBillDto' }],
          },
        },
      });
      const candidate = components?.schemas?.['CandidateBillDto'];
      expect(
        Object.keys(
          (candidate as { properties: Record<string, unknown> }).properties,
        ).toSorted(),
      ).toEqual([
        'bill_date',
        'created_by_name',
        'currency',
        'id',
        'market_name',
        'reasons',
        'source',
        'total_amount',
      ]);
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
      unknown_shops: [],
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
