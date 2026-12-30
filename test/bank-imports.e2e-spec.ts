import { createHash, randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { MikroORM } from '@mikro-orm/postgresql';
import request from 'supertest';
import type { Test } from 'supertest';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  TestUser,
} from './utils/app';
import type {
  BankImportDetailDto,
  BankImportDto,
} from '../src/modules/bank-import';

type Row = Record<string, unknown>;

const NO_ROWS = {
  new: 0,
  created: 0,
  linked: 0,
  already_imported: 0,
  skipped: 0,
  skipped_by_user: 0,
};

// Listing, reading and cancelling statement imports (HAN-68). Imports
// and their rows are inserted with SQL; bank-import-upload.e2e-spec.ts uploads.
describe('Bank imports (e2e)', () => {
  let app: NestExpressApplication;
  let user: TestUser;
  let userId: string;

  const sql = (query: string, params: unknown[] = []): Promise<Row[]> =>
    app.get(MikroORM).em.getConnection().execute<Row[]>(query, params);

  const send = (
    method: 'get' | 'delete',
    path = '',
    { as = user, hid = user.householdId } = {},
  ): Test =>
    request(app.getHttpServer())
      [method](`/households/${hid}/bank-imports${path}`)
      .set('Authorization', `Bearer ${as.accessToken}`);

  const list = async (): Promise<BankImportDto[]> =>
    (await send('get').expect(200)).body as BankImportDto[];

  const read = async (id: string): Promise<BankImportDetailDto> =>
    (await send('get', `/${id}`).expect(200)).body as BankImportDetailDto;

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
      household_id: user.householdId,
      bank: 'maib',
      format: 'pdf',
      file_sha256: createHash('sha256').update(randomUUID()).digest('hex'),
      status: 'pending',
      created_by_user_id: userId,
      ...row,
    });

  const addRow = (
    import_id: string,
    row_index: number,
    row: Row = {},
  ): Promise<string> =>
    insert('bank_transactions', {
      import_id,
      household_id: user.householdId,
      row_index,
      operation_date: '2026-06-05',
      amount: '-55.69',
      currency: 'MDL',
      raw_merchant: 'LINELLA 222',
      fingerprint: createHash('sha256').update(randomUUID()).digest('hex'),
      type: 'expense',
      ...row,
    });

  const idOf = async (email: string): Promise<string> =>
    String(
      (await sql('select id from users where email = ?', [email]))[0]?.['id'],
    );

  const join = async (member: TestUser, householdId: string): Promise<void> => {
    await sql(
      `insert into household_members (household_id, user_id, role) values (?, ?, 'member')`,
      [householdId, await idOf(member.email)],
    );
  };

  const statusOf = async (id: string): Promise<unknown> =>
    (await sql('select status from bank_imports where id = ?', [id]))[0]?.[
      'status'
    ];

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(async () => {
    // A fresh household per test; registration is rate-limited.
    resetThrottling(app);
    user = await registerUser(app, 'imports');
    userId = await idOf(user.email);
  });

  afterAll(async () => {
    await app.close();
  });

  it('lists imports newest first, without cancelled ones', async () => {
    const processing = await addImport({
      status: 'processing',
      created_at: '2026-12-01T10:00:00Z',
    });
    const failed = await addImport({
      status: 'failed',
      error_code: 'parse_failed',
      created_at: '2026-12-04T10:00:00Z',
    });
    await addImport({
      status: 'cancelled',
      created_at: '2026-12-05T10:00:00Z',
    });
    const confirmed = await addImport({
      status: 'confirmed',
      confirmed_at: '2026-12-03T11:00:00Z',
      created_at: '2026-12-03T10:00:00Z',
    });
    const pending = await addImport({ created_at: '2026-12-02T10:00:00Z' });

    const imports = await list();
    expect(imports.map((i) => i.id)).toEqual([
      failed,
      confirmed,
      pending,
      processing,
    ]);
    expect(imports[0]).toEqual({
      id: failed,
      bank: 'maib',
      format: 'pdf',
      status: 'failed',
      error_code: 'parse_failed',
      created_by: { id: userId, first_name: 'imports' },
      created_at: '2026-12-04T10:00:00.000Z',
      confirmed_at: null,
      total: 0,
      counts: NO_ROWS,
    });
    expect(imports[1]).toMatchObject({
      error_code: null,
      confirmed_at: '2026-12-03T11:00:00.000Z',
    });
  });

  it('answers an empty list', async () => {
    expect(await list()).toEqual([]);
  });

  it('shows a failed import of an unknown bank', async () => {
    const id = await addImport({
      bank: null,
      status: 'failed',
      error_code: 'unsupported_file',
    });
    const [listed] = await list();
    expect(listed).toMatchObject({ id, bank: null });
    expect(listed).not.toHaveProperty('warnings');
    expect(await read(id)).toMatchObject({ id, bank: null, warnings: [] });
  });

  it('shows the warnings of a confirmed import, not in the list', async () => {
    const confirmed = {
      status: 'confirmed',
      confirmed_at: '2026-12-03T11:00:00Z',
    };
    const warnings = [
      { kind: 'unread_row', page: 3, text: '2026-06-05 LINELLA' },
      { kind: 'total_missing', total: 'in' },
    ];
    const id = await addImport({
      ...confirmed,
      warnings: JSON.stringify(warnings),
    });
    const clean = await addImport(confirmed);
    expect((await read(id)).warnings).toEqual(warnings);
    expect((await read(clean)).warnings).toEqual([]);
    for (const listed of await list()) {
      expect(listed).not.toHaveProperty('warnings');
    }
  });

  it('counts rows by status', async () => {
    const id = await addImport({ created_at: '2026-12-02T10:00:00Z' });
    const other = await addImport({ created_at: '2026-12-01T10:00:00Z' });
    await addRow(id, 0);
    await addRow(id, 1);
    await addRow(id, 2, { status: 'skipped', type: 'income', amount: '10' });
    await addRow(id, 3, { status: 'already_imported' });
    await addRow(other, 0, { status: 'skipped_by_user' });

    const counted = {
      total: 4,
      counts: { ...NO_ROWS, new: 2, skipped: 1, already_imported: 1 },
    };
    const [first, second] = await list();
    expect(first).toMatchObject(counted);
    expect(second).toMatchObject({
      total: 1,
      counts: { ...NO_ROWS, skipped_by_user: 1 },
    });
    expect(await read(id)).toMatchObject(counted);
  });

  it('shows no uploader once the account is gone', async () => {
    await addImport({ created_by_user_id: null });
    expect(await list()).toMatchObject([{ created_by: null }]);
  });

  it('reads an import with its rows in the order of the file', async () => {
    const id = await addImport();
    const second = await addRow(id, 1);
    const first = await addRow(id, 0, {
      account_mask: '0000',
      booking_date: '2026-06-07',
      amount: '-831.16',
      original_amount: '-40.70',
      original_currency: 'EUR',
      fee: '1.50',
      balance_after: '99.00',
      bank_tx_id: 'TX-1',
      raw_merchant: 'REWE Markt',
      raw_description: 'REWE Markt GmbH',
      status: 'already_imported',
      duplicate_of_id: second,
    });

    const { transactions, warnings, ...head } = await read(id);
    expect(warnings).toEqual([]);
    expect(head).toEqual((await list())[0]);
    expect(transactions).toEqual([
      {
        id: first,
        row_index: 0,
        account_mask: '0000',
        operation_date: '2026-06-05',
        booking_date: '2026-06-07',
        amount: '-831.16',
        currency: 'MDL',
        original_amount: '-40.70',
        original_currency: 'EUR',
        fee: '1.50',
        raw_merchant: 'REWE Markt',
        raw_description: 'REWE Markt GmbH',
        type: 'expense',
        status: 'already_imported',
        bill_id: null,
        duplicate_of_id: second,
      },
      {
        id: second,
        row_index: 1,
        account_mask: null,
        operation_date: '2026-06-05',
        booking_date: null,
        amount: '-55.69',
        currency: 'MDL',
        original_amount: null,
        original_currency: null,
        fee: null,
        raw_merchant: 'LINELLA 222',
        raw_description: null,
        type: 'expense',
        status: 'new',
        bill_id: null,
        duplicate_of_id: null,
      },
    ]);
  });

  it('cancels an import, which leaves the list but can be read', async () => {
    const id = await addImport();
    await addRow(id, 0);
    await send('delete', `/${id}`).expect(204);
    await send('delete', `/${id}`).expect(204);
    expect(await list()).toEqual([]);
    expect(await read(id)).toMatchObject({
      status: 'cancelled',
      total: 0,
      transactions: [],
    });
  });

  it('lets another member cancel it', async () => {
    const member = await registerUser(app, 'member');
    await join(member, user.householdId);
    const id = await addImport();
    await send('delete', `/${id}`, { as: member }).expect(204);
    expect(await statusOf(id)).toBe('cancelled');
  });

  it('refuses to cancel a confirmed import', async () => {
    const id = await addImport({
      status: 'confirmed',
      confirmed_at: '2026-12-03T11:00:00Z',
    });
    const res = await send('delete', `/${id}`).expect(409);
    expect(res.body).toEqual({
      statusCode: 409,
      message: expect.any(String) as string,
      reason: 'not_cancellable',
      status: 'confirmed',
    });
  });

  it('hides an import of another household of the user', async () => {
    const other = await registerUser(app, 'other');
    await join(user, other.householdId);
    const id = await addImport();
    const wrong = { hid: other.householdId };
    await send('get', `/${id}`, wrong).expect(404);
    await send('delete', `/${id}`, wrong).expect(404);
    expect((await send('get', '', wrong).expect(200)).body).toEqual([]);
    expect(await statusOf(id)).toBe('pending');
  });

  it('guards every route', async () => {
    const outsider = await registerUser(app, 'outsider');
    const id = await addImport();
    const routes = [
      ['get', ''],
      ['get', `/${id}`],
      ['delete', `/${id}`],
    ] as const;
    for (const [method, path] of routes) {
      await request(app.getHttpServer())
        [method](`/households/${user.householdId}/bank-imports${path}`)
        .expect(401);
      await send(method, path, { as: outsider, hid: user.householdId }).expect(
        403,
      );
    }
    await send('get', '/not-a-uuid').expect(400);
    await send('delete', '/not-a-uuid').expect(400);
    expect(await statusOf(id)).toBe('pending');
  });
});
