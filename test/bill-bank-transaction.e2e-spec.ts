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
import { EXCHANGE_RATE_PROVIDER } from '../src/modules/exchange-rate';
import { StubProvider } from '../src/modules/exchange-rate/testing';

type Row = Record<string, unknown>;

const newHash = (): string =>
  createHash('sha256').update(randomUUID()).digest('hex');

// Every answer with one bill shows the statement row behind it (HAN-280).
describe('bank_transaction of a bill (e2e)', () => {
  let app: NestExpressApplication;
  let user: TestUser;

  const COLUMNS = {
    operation_date: '2026-06-05',
    booking_date: '2026-06-07',
    account_mask: '1234',
    amount: '-55.69',
    currency: 'MDL',
    original_amount: '-2.80',
    original_currency: 'EUR',
    raw_merchant: 'LINELLA 222',
  };
  const BLOCK = { ...COLUMNS, linked: false, other_household: null };

  const insert = async (table: string, row: Row): Promise<string> => {
    const values = { id: randomUUID(), ...row };
    const columns = Object.keys(values);
    await app
      .get(MikroORM)
      .em.getConnection()
      .execute(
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

  /** A row of a confirmed statement behind the bill. */
  const addRow = async (bill_id: string, status = 'created'): Promise<void> => {
    const household_id = user.householdId;
    const import_id = await insert('bank_imports', {
      household_id,
      bank: 'maib',
      format: 'pdf',
      file_sha256: newHash(),
      status: 'confirmed',
      confirmed_at: '2026-12-24T10:00:00Z',
    });
    await insert('bank_transactions', {
      import_id,
      household_id,
      row_index: 0,
      type: 'expense',
      ...COLUMNS,
      raw_description: 'P2P IVAN POPESCU',
      balance_after: '99.00',
      fingerprint: newHash(),
      status,
      bill_id,
    });
  };

  const http = (
    method: 'get' | 'put' | 'post',
    path: string,
    hid = user.householdId,
  ): request.Test =>
    request(app.getHttpServer())
      [method](`/households/${hid}/bills${path}`)
      .set('Authorization', `Bearer ${user.accessToken}`);

  const blockOf = (res: request.Response): unknown =>
    (res.body as Row)['bank_transaction'];

  const getBlock = async (id: string): Promise<unknown> =>
    blockOf(await http('get', `/${id}`).expect(200));

  const LINE = { raw_name: 'item', product_count: 1, amount: 55.69 };

  beforeAll(async () => {
    app = await createTestApp({
      override: (builder) =>
        builder
          .overrideProvider(EXCHANGE_RATE_PROVIDER)
          .useValue(new StubProvider('TEST-BANK')),
    });
  });

  beforeEach(async () => {
    resetThrottling(app);
    user = await registerUser(app, 'bill-bank');
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET shows the statement data', async () => {
    const id = await addBill();
    await addRow(id);
    const res = await http('get', `/${id}`).expect(200);
    expect(blockOf(res)).toEqual(BLOCK);
    expect(res.text).not.toContain('POPESCU');
    expect(res.text).not.toContain('99.00');
  });

  it('GET answers null without a statement', async () => {
    expect(await getBlock(await addBill({ source: 'manual' }))).toBeNull();
  });

  it('POST answers null', async () => {
    const category_id = await insert('categories', {
      name: 'Statement spec',
      household_id: user.householdId,
    });
    const res = await http('post', '')
      .send({
        bill_date: '2026-06-05',
        total_amount: 55.69,
        items: [{ category_id, product_count: 1, amount: 55.69 }],
      })
      .expect(201);
    expect(blockOf(res)).toBeNull();
  });

  it('PUT keeps the data', async () => {
    const id = await addBill();
    await addRow(id);
    const res = await http('put', `/${id}`)
      .send({ description: 'x' })
      .expect(200);
    expect(blockOf(res)).toEqual(BLOCK);
  });

  it('confirm shows the data', async () => {
    const id = await addBill({ source: 'photo', status: 'draft' });
    await addRow(id, 'linked');
    const res = await http('post', `/${id}/confirm`)
      .send({ bill_date: '2026-06-05', total_amount: 55.69, items: [LINE] })
      .expect(200);
    expect(blockOf(res)).toEqual({ ...BLOCK, linked: true });
  });

  it('mark and unmark follow the links', async () => {
    const photo = await addBill({ source: 'photo' });
    const bank = await addBill();
    await addRow(bank);

    const marked = await http('post', `/${bank}/mark-duplicate`)
      .send({ duplicate_of_id: photo })
      .expect(200);
    expect(blockOf(marked)).toEqual(BLOCK);
    expect(await getBlock(photo)).toEqual(BLOCK);

    const unmarked = await http('post', `/${bank}/unmark-duplicate`).expect(
      200,
    );
    expect(blockOf(unmarked)).toEqual(BLOCK);
    expect(await getBlock(photo)).toBeNull();
  });

  it('the lists have no such field', async () => {
    const draft = await addBill({ source: 'photo', status: 'draft' });
    await addRow(draft, 'linked');
    const bill = await addBill();
    await addRow(bill);

    for (const [path, id] of [
      ['/drafts', draft],
      ['', bill],
    ] as const) {
      const res = await http('get', path).expect(200);
      const { data } = res.body as { data: Row[] };
      expect(data.map((row) => row['id'])).toContain(id);
      for (const row of data)
        expect(row).not.toHaveProperty('bank_transaction');
    }
  });

  it('a bill of another budget is not found', async () => {
    const id = await addBill();
    await addRow(id);
    const other = await registerUser(app, 'second');
    await app
      .get(MikroORM)
      .em.getConnection()
      .execute(
        `insert into household_members (household_id, user_id, role)
         select ?, id, 'member' from users where email = ?`,
        [other.householdId, user.email],
      );
    await http('get', '', other.householdId).expect(200);
    await http('get', `/${id}`, other.householdId).expect(404);
  });
});
