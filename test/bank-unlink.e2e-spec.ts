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
import { BankImportsClient } from './utils/bank-imports';
import { defined } from '../src/common/testing/defined';
import type {
  BillDetailResponseDto,
  BillListResponseDto,
} from '../src/modules/bill';
import { EXCHANGE_RATE_PROVIDER } from '../src/modules/exchange-rate';
import { StubProvider } from '../src/modules/exchange-rate/testing';

// Undoing a link of a bank operation to a bill over HTTP (HAN-288).
describe('Unlinking a bank operation (e2e)', () => {
  let app: NestExpressApplication;
  let imports: BankImportsClient;
  let user: TestUser;

  const http = (
    method: 'get' | 'put' | 'post' | 'delete',
    path: string,
    { as = user, hid = user.householdId } = {},
  ): Test =>
    request(app.getHttpServer())
      [method](`/households/${hid}/bills${path}`)
      .set('Authorization', `Bearer ${as.accessToken}`);

  const unlink = (
    id: string,
    options?: { as?: TestUser; hid?: string },
  ): Test => http('post', `/${id}/unlink-bank-transaction`, options);

  const detail = (res: { body: unknown }): BillDetailResponseDto =>
    res.body as BillDetailResponseDto;

  /** A receipt that a confirmed statement was linked to. */
  const linked = async (): Promise<string> => {
    const bill = await imports.insert('bills', {
      household_id: user.householdId,
      market_name_raw: 'Linella',
      amount: '55.69',
      currency: 'MDL',
      bill_date: '2026-06-05',
      status: 'confirmed',
      source: 'photo',
    });
    const id = await imports.addImport(user.householdId);
    const row = await imports.addRow(user.householdId, id, 0);
    await imports
      .send('post', `/${id}/confirm`, user)
      .send({
        decisions: [{ transaction_id: row, action: 'link', bill_id: bill }],
      })
      .expect(200);
    return bill;
  };

  /** Moves the bill to a new budget of `user` and `member`; returns it. */
  const moveAway = async (bill: string): Promise<TestUser> => {
    const member = await registerUser(app, 'member');
    await imports.join(user, member.householdId);
    await http('post', '/move')
      .send({ bill_ids: [bill], target_household_id: member.householdId })
      .expect(200);
    return member;
  };

  beforeAll(async () => {
    app = await createTestApp({
      override: (builder) =>
        builder
          .overrideProvider(EXCHANGE_RATE_PROVIDER)
          .useValue(new StubProvider('TEST-UNLINK')),
    });
    imports = new BankImportsClient(app);
  });

  beforeEach(async () => {
    resetThrottling(app);
    user = await registerUser(app, 'unlink');
  });

  afterAll(async () => {
    await app.close();
  });

  it('makes two bills of one', async () => {
    const bill = await linked();
    expect(
      detail(await http('get', `/${bill}`).expect(200)).bank_transaction,
    ).toMatchObject({ linked: true, other_household: null });

    const answer = detail(await unlink(bill).expect(200));

    expect(answer).toMatchObject({ id: bill, bank_transaction: null });
    expect(answer.possible_duplicates).toEqual([]);
    const { data } = (await http('get', '').expect(200))
      .body as BillListResponseDto;
    expect(data).toHaveLength(2);
    const bank = defined(data.find(({ id }) => id !== bill));
    expect(
      detail(await http('get', `/${bank.id}`).expect(200)).bank_transaction,
    ).toMatchObject({ linked: false, raw_merchant: 'LINELLA 222' });
    await unlink(bill).expect(400);
  });

  it('lets any member unlink and nobody else', async () => {
    const bill = await linked();
    const { householdId: hid } = user;
    const member = await registerUser(app, 'member');
    await request(app.getHttpServer())
      .post(`/households/${hid}/bills/${bill}/unlink-bank-transaction`)
      .expect(401);
    await unlink(bill, { as: member }).expect(403);
    await unlink('abc').expect(400);
    await imports.join(member, hid);
    await unlink(bill, { as: member }).expect(200);
  });

  it('refuses a deleted budget', async () => {
    const bill = await linked();
    await imports.sql('update households set deleted_at = now() where id = ?', [
      user.householdId,
    ]);
    await unlink(bill).expect(403);
  });

  describe('of a bill moved to another budget', () => {
    it('names the budget of the statement to its member', async () => {
      const bill = await linked();
      const { householdId: hid } = await moveAway(bill);
      const [household] = await imports.sql(
        'select id, name from households where id = ?',
        [user.householdId],
      );
      const original = await imports.insert('bills', {
        household_id: hid,
        amount: '55.69',
        currency: 'MDL',
        bill_date: '2026-06-05',
        status: 'confirmed',
        source: 'photo',
      });

      for (const answer of [
        await http('get', `/${bill}`, { hid }),
        await http('put', `/${bill}`, { hid }).send({ description: 'x' }),
        await http('post', `/${bill}/mark-duplicate`, { hid }).send({
          duplicate_of_id: original,
        }),
        await http('post', `/${bill}/unmark-duplicate`, { hid }),
      ]) {
        expect(answer.status).toBe(200);
        expect(detail(answer).bank_transaction).toMatchObject({
          linked: true,
          other_household: household,
          account_mask: null,
          raw_merchant: null,
        });
      }
    });

    it('hides it from the others, who unlink all the same', async () => {
      const bill = await linked();
      const as = await moveAway(bill);
      const hid = as.householdId;
      expect(
        detail(await http('get', `/${bill}`, { as, hid }).expect(200))
          .bank_transaction?.other_household,
      ).toEqual({ id: null, name: null });

      const res = await unlink(bill, { as, hid }).expect(200);

      expect(detail(res).bank_transaction).toBeNull();
      const { data } = (await http('get', '', { as, hid }).expect(200))
        .body as BillListResponseDto;
      const bank = defined(data.find(({ id }) => id !== bill));
      expect(
        detail(await http('get', `/${bank.id}`, { as, hid }).expect(200))
          .bank_transaction,
      ).toMatchObject({
        linked: false,
        account_mask: null,
        raw_merchant: null,
        other_household: { id: null, name: null },
      });

      // Deleted there, the operation does not come back here.
      await http('delete', `/${bank.id}`, { as, hid }).expect(204);
      expect(
        await imports.sql(
          'select status, bill_id from bank_transactions where household_id = ?',
          [user.householdId],
        ),
      ).toEqual([{ status: 'skipped_by_user', bill_id: null }]);
    });
  });

  it('is in Swagger', () => {
    const { paths, components } = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    const route =
      paths['/households/{hid}/bills/{id}/unlink-bank-transaction']?.post;
    expect(Object.keys(route?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '400', '401', '403', '404']),
    );
    expect(components?.schemas?.['BillBankTransactionDto']).toMatchObject({
      properties: {
        linked: { type: 'boolean' },
        other_household: { nullable: true },
      },
      required: expect.arrayContaining([
        'linked',
        'other_household',
      ]) as string[],
    });
  });
});
