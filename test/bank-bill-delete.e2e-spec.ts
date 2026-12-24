import { createHash, randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { MikroORM } from '@mikro-orm/postgresql';
import request from 'supertest';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  TestUser,
} from './utils/app';
import { BankTransactionDedupService } from '../src/modules/bank-import';

type Row = Record<string, unknown>;

const newHash = (): string =>
  createHash('sha256').update(randomUUID()).digest('hex');

// A deleted bank expense is skipped in its statement, so the next statement
// does not bring it back (HAN-68).
describe('Deleting a bill of a bank statement (e2e)', () => {
  let app: NestExpressApplication;
  let user: TestUser;

  const sql = (query: string, params: unknown[] = []): Promise<Row[]> =>
    app.get(MikroORM).em.getConnection().execute<Row[]>(query, params);

  const insert = async (table: string, row: Row): Promise<string> => {
    const values = { id: randomUUID(), ...row };
    const columns = Object.keys(values);
    await sql(
      `insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`,
      Object.values(values),
    );
    return values.id;
  };

  const addBill = (row: Row = {}): Promise<string> =>
    insert('bills', {
      household_id: user.householdId,
      amount: '55.69',
      currency: 'MDL',
      bill_date: '2026-06-05',
      status: 'confirmed',
      source: 'bank',
      ...row,
    });

  const addImport = (row: Row = {}): Promise<string> =>
    insert('bank_imports', {
      household_id: user.householdId,
      bank: 'maib',
      format: 'pdf',
      file_sha256: newHash(),
      status: 'confirmed',
      confirmed_at: '2026-12-24T10:00:00Z',
      ...row,
    });

  const addRow = (import_id: string, row: Row = {}): Promise<string> =>
    insert('bank_transactions', {
      import_id,
      household_id: user.householdId,
      row_index: 0,
      operation_date: '2026-06-05',
      amount: '-55.69',
      currency: 'MDL',
      raw_merchant: 'LINELLA 222',
      fingerprint: newHash(),
      type: 'expense',
      ...row,
    });

  const outcome = async (id: string): Promise<Row | undefined> =>
    (
      await sql('select status, bill_id from bank_transactions where id = ?', [
        id,
      ])
    )[0];

  const deleteBill = (id: string, hid = user.householdId): request.Test =>
    request(app.getHttpServer())
      .delete(`/households/${hid}/bills/${id}`)
      .set('Authorization', `Bearer ${user.accessToken}`);

  /** Another household of the user. */
  const secondHousehold = async (): Promise<string> => {
    const other = await registerUser(app, 'second');
    await sql(
      `insert into household_members (household_id, user_id, role)
       select ?, id, 'member' from users where email = ?`,
      [other.householdId, user.email],
    );
    return other.householdId;
  };

  const SKIPPED = { status: 'skipped_by_user', bill_id: null };

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(async () => {
    resetThrottling(app);
    user = await registerUser(app, 'bank-bill');
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(['created', 'linked'])('skips a %s row', async (status) => {
    const bill_id = await addBill();
    const row = await addRow(await addImport(), { status, bill_id });
    await deleteBill(bill_id).expect(204);
    expect(await outcome(row)).toEqual(SKIPPED);
  });

  it('updates every row of the bill and no other', async () => {
    const importId = await addImport();
    const bill_id = await addBill();
    const other = { status: 'created', bill_id: await addBill() };
    const rows = [
      await addRow(importId, { row_index: 0, status: 'linked', bill_id }),
      await addRow(importId, { row_index: 1, status: 'linked', bill_id }),
    ];
    const kept = await addRow(importId, { row_index: 2, ...other });

    await deleteBill(bill_id).expect(204);
    for (const row of rows) expect(await outcome(row)).toEqual(SKIPPED);
    expect(await outcome(kept)).toEqual(other);
  });

  it('finds the row of a moved bill', async () => {
    const household_id = await secondHousehold();
    const bill_id = await addBill({ household_id });
    const row = await addRow(await addImport(), { status: 'created', bill_id });
    await deleteBill(bill_id, household_id).expect(204);
    expect(await outcome(row)).toEqual(SKIPPED);
  });

  it('changes no row for a bill of no statement', async () => {
    const other = { status: 'created', bill_id: await addBill() };
    const row = await addRow(await addImport(), other);
    await deleteBill(await addBill({ source: 'manual' })).expect(204);
    expect(await outcome(row)).toEqual(other);
  });

  it('is not brought back by the next statement', async () => {
    const fingerprint = newHash();
    const bill_id = await addBill();
    const original = await addRow(await addImport(), {
      status: 'created',
      bill_id,
      fingerprint,
    });
    await deleteBill(bill_id).expect(204);

    const next = await addImport({ status: 'pending', confirmed_at: null });
    const row = await addRow(next, { fingerprint });
    const marked = await app
      .get(MikroORM)
      .em.fork()
      .transactional((tx) =>
        app.get(BankTransactionDedupService).markAlreadyImported(tx, next),
      );
    expect(marked).toBe(1);
    expect(
      await sql(
        'select status, duplicate_of_id from bank_transactions where id = ?',
        [row],
      ),
    ).toEqual([{ status: 'already_imported', duplicate_of_id: original }]);
  });

  it('keeps the row of a bank bill that takes over from a deleted photo', async () => {
    const photo = await addBill({ source: 'photo' });
    const bill_id = await addBill({
      status: 'duplicate',
      duplicate_of_id: photo,
    });
    const row = await addRow(await addImport(), { status: 'created', bill_id });
    await deleteBill(photo).expect(204);
    expect(
      await sql('select status from bills where id = ?', [bill_id]),
    ).toEqual([{ status: 'confirmed' }]);
    expect(await outcome(row)).toEqual({ status: 'created', bill_id });
  });

  it('changes nothing when the delete is refused', async () => {
    const wrong = await secondHousehold();
    const kept = { status: 'created', bill_id: await addBill() };
    const row = await addRow(await addImport(), kept);
    await deleteBill(kept.bill_id, wrong).expect(404);
    expect(await outcome(row)).toEqual(kept);
  });
});
