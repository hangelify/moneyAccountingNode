import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { createTestApp, registerUser, TestUser } from './utils/app';
import type { LimitReportDto } from '../src/modules/category-limit';
import { todayIsoDate } from '../src/common/utils/calendar-date';

interface ByGroupBody {
  data: { id: string; total_amount: number; group_amount: number | null }[];
  meta: { total: number };
  group: { id: string; name: string };
  category: { id: string; name: string; archived: boolean } | null;
  period_type: string;
  start: string;
  end: string;
  group_total: number;
  household_currency: string;
  unconverted_lines: number;
}

interface Item {
  category_id?: string;
  group_id?: string;
  amount: number;
}

// HAN-198 through the real app: guards, ValidationPipe, route order against
// GET /bills/:id, Swagger, and the totals against the limits report's group
// row and its breakdown.
describe('GET /households/:hid/bills/by-category-group/:groupId (e2e)', () => {
  let app: NestExpressApplication;
  let user: TestUser;
  let stranger: TestUser;
  let groceries = '';
  let bread = '';
  let dairy = '';
  let toys = '';
  let mixedBill = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const auth = (u: TestUser): string => `Bearer ${u.accessToken}`;
  const as = (r: request.Test, u: TestUser = user): request.Test =>
    r.set('Authorization', auth(u));
  const byGroup = (
    groupId: string,
    query = 'period_type=MONTHLY',
    u: TestUser = user,
    hid = user.householdId,
  ): request.Test =>
    as(
      http().get(
        `/households/${hid}/bills/by-category-group/${groupId}?${query}`,
      ),
      u,
    );

  const category = async (u: TestUser, name: string): Promise<string> => {
    const res = await as(
      http().post(`/households/${u.householdId}/categories`),
      u,
    )
      .send({ name })
      .expect(201);
    return (res.body as { id: string }).id;
  };

  const group = async (name: string, limited = true): Promise<string> => {
    const res = await as(
      http().post(`/households/${user.householdId}/category-groups`),
    )
      .send({ name })
      .expect(201);
    const id = (res.body as { id: string }).id;
    if (limited) {
      await as(
        http().post(
          `/households/${user.householdId}/category-limits/groups/${id}`,
        ),
      )
        .send({ period_type: 'MONTHLY', amount: 400 })
        .expect(201);
    }
    return id;
  };

  const createBill = async (items: Item[]): Promise<string> => {
    const res = await as(http().post(`/households/${user.householdId}/bills`))
      .send({
        bill_date: todayIsoDate(),
        currency: 'EUR',
        total_amount: items.reduce((s, i) => s + i.amount, 0),
        items: items.map((i) => ({ ...i, product_count: 1 })),
      })
      .expect(201);
    return (res.body as { id: string }).id;
  };

  const report = async (): Promise<LimitReportDto> =>
    (
      await as(
        http().get(
          `/households/${user.householdId}/category-limits/report?period_type=MONTHLY`,
        ),
      ).expect(200)
    ).body as LimitReportDto;

  beforeAll(async () => {
    app = await createTestApp();
    user = await registerUser(app, 'bills-by-group');
    stranger = await registerUser(app, 'bills-by-group-stranger');
    groceries = await group('Groceries HAN-198');
    bread = await category(user, 'Bread HAN-198');
    dairy = await category(user, 'Dairy HAN-198');
    toys = await category(user, 'Toys HAN-198');
    await as(
      http().put(
        `/households/${user.householdId}/category-groups/${groceries}/categories`,
      ),
    )
      .send({ category_ids: [bread, dairy] })
      .expect(200);
    await as(http().post(`/households/${user.householdId}/category-limits`))
      .send({ category_id: toys, period_type: 'MONTHLY', amount: 100 })
      .expect(201);

    mixedBill = await createBill([
      { category_id: bread, amount: 10 },
      { category_id: toys, amount: 3 },
    ]);
    await createBill([{ category_id: dairy, amount: 5.5 }]);
    await createBill([{ category_id: toys, group_id: groceries, amount: 7 }]);
    await createBill([{ group_id: groceries, amount: 4 }]);
  });

  afterAll(async () => {
    await app.close();
  });

  it('lists the group bills with contribution, group and period', async () => {
    const body = (await byGroup(groceries).expect(200)).body as ByGroupBody;
    expect(body.meta.total).toBe(4);
    const mixed = body.data.find((x) => x.id === mixedBill);
    expect(mixed).toMatchObject({ total_amount: 13, group_amount: 10 });
    expect(body).toMatchObject({
      group: { id: groceries, name: 'Groceries HAN-198' },
      category: null,
      period_type: 'MONTHLY',
      household_currency: 'EUR',
      unconverted_lines: 0,
    });
  });

  it("the total equals the report's group row", async () => {
    const row = (await report()).groups.find((g) => g.target.id === groceries);
    const body = (await byGroup(groceries).expect(200)).body as ByGroupBody;
    expect(body.group_total).toBe(26.5);
    expect(body.group_total).toBe(row?.spent);
    expect(body.start).toBe((await report()).start);
  });

  it("with category_id each total equals the report's breakdown row", async () => {
    const row = (await report()).groups.find((g) => g.target.id === groceries);
    expect(row?.categories.length).toBe(4);
    for (const part of row?.categories ?? []) {
      const body = (
        await byGroup(
          groceries,
          `period_type=MONTHLY&category_id=${part.category_id ?? 'none'}`,
        ).expect(200)
      ).body as ByGroupBody;
      expect(body.group_total).toBe(part.spent);
    }
  });

  it.each([
    ['no period_type', ''],
    [
      'a category_id neither a UUID nor none',
      'period_type=MONTHLY&category_id=abc',
    ],
    ['an invalid date', 'period_type=MONTHLY&date=2026-13-01'],
  ])('rejects %s with 400', async (_case, query) => {
    await byGroup(groceries, query).expect(400);
  });

  it('rejects a non-UUID group id with 400', async () => {
    await byGroup('not-a-uuid').expect(400);
  });

  it("answers 404 for another household's group or category, and a deleted group", async () => {
    const strangerCategory = await category(stranger, 'Bread HAN-198');
    await byGroup(randomUUID()).expect(404);
    await byGroup(
      groceries,
      `period_type=MONTHLY&category_id=${strangerCategory}`,
    ).expect(404);
    const gone = await group('Gone HAN-198', false);
    await as(
      http().delete(`/households/${user.householdId}/category-groups/${gone}`),
    ).expect((res) => {
      expect([200, 204]).toContain(res.status);
    });
    await byGroup(gone).expect(404);
  });

  it("forbids another household's list", async () => {
    await byGroup(groceries, 'period_type=MONTHLY', stranger).expect(403);
  });

  it('requires a token', async () => {
    await http()
      .get(
        `/households/${user.householdId}/bills/by-category-group/${groceries}?period_type=MONTHLY`,
      )
      .expect(401);
  });

  it('leaves GET /bills/:id working', async () => {
    const res = await as(
      http().get(`/households/${user.householdId}/bills/${mixedBill}`),
    ).expect(200);
    expect((res.body as { id: string }).id).toBe(mixedBill);
  });

  it('is documented in Swagger', async () => {
    const res = await http().get('/api-json').expect(200);
    const doc = res.body as {
      paths: Record<string, { get?: { parameters: { name: string }[] } }>;
      components: { schemas: Record<string, unknown> };
    };
    const op =
      doc.paths['/households/{hid}/bills/by-category-group/{groupId}']?.get;
    expect(op?.parameters.map((p) => p.name)).toEqual(
      expect.arrayContaining(['period_type', 'date', 'category_id', 'page']),
    );
    expect(doc.components.schemas).toHaveProperty('BillsByGroupResponseDto');
  });
});
