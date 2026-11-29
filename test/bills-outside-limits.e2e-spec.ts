import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { createTestApp, registerUser, TestUser } from './utils/app';
import type { LimitReportDto } from '../src/modules/category-limit';
import { todayIsoDate } from '../src/common/utils/calendar-date';

interface OutsideBody {
  data: { id: string; total_amount: number; other_amount: number | null }[];
  meta: { total: number };
  period_type: string;
  start: string;
  end: string;
  other_total: number;
  household_currency: string;
  unconverted_lines: number;
}

// HAN-155 through the real app: guards, ValidationPipe, route order against
// GET /bills/:id, Swagger, and the total against the report's other_spent.
describe('GET /households/:hid/bills/outside-limits (e2e)', () => {
  let app: NestExpressApplication;
  let user: TestUser;
  let stranger: TestUser;
  let food = '';
  let home = '';
  let mixedBill = '';

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const auth = (u: TestUser): string => `Bearer ${u.accessToken}`;
  const outside = (
    query = 'period_type=MONTHLY',
    as: TestUser = user,
    hid = user.householdId,
  ): request.Test =>
    http()
      .get(`/households/${hid}/bills/outside-limits?${query}`)
      .set('Authorization', auth(as));

  const category = async (u: TestUser, name: string): Promise<string> => {
    const res = await http()
      .post(`/households/${u.householdId}/categories`)
      .set('Authorization', auth(u))
      .send({ name })
      .expect(201);
    return (res.body as { id: string }).id;
  };

  const createBill = async (lines: [string, number][]): Promise<string> => {
    const res = await http()
      .post(`/households/${user.householdId}/bills`)
      .set('Authorization', auth(user))
      .send({
        bill_date: todayIsoDate(),
        currency: 'EUR',
        total_amount: lines.reduce((s, [, a]) => s + a, 0),
        items: lines.map(([category_id, amount]) => ({
          category_id,
          product_count: 1,
          amount,
        })),
      })
      .expect(201);
    return (res.body as { id: string }).id;
  };

  beforeAll(async () => {
    app = await createTestApp();
    user = await registerUser(app, 'outside-limits');
    stranger = await registerUser(app, 'outside-limits-stranger');
    food = await category(user, 'Food HAN-155');
    home = await category(user, 'Home HAN-155');
    await http()
      .post(`/households/${user.householdId}/category-limits`)
      .set('Authorization', auth(user))
      .send({ category_id: food, period_type: 'MONTHLY', amount: 100 })
      .expect(201);
    mixedBill = await createBill([
      [food, 30],
      [home, 50],
    ]);
    await createBill([[home, 12.34]]);
    await createBill([[food, 5]]);
  });

  afterAll(async () => {
    await app.close();
  });

  it('lists bills outside limits with contribution and total', async () => {
    const body = (await outside().expect(200)).body as OutsideBody;
    expect(body.meta.total).toBe(2);
    expect(body.data.find((b) => b.id === mixedBill)).toMatchObject({
      total_amount: 80,
      other_amount: 50,
    });
    expect(body).toMatchObject({
      period_type: 'MONTHLY',
      other_total: 62.34,
      household_currency: 'EUR',
      unconverted_lines: 0,
    });
  });

  it("the total and period equal the limits report's other_spent and period", async () => {
    const report = (
      await http()
        .get(
          `/households/${user.householdId}/category-limits/report?period_type=MONTHLY`,
        )
        .set('Authorization', auth(user))
        .expect(200)
    ).body as LimitReportDto;
    const body = (await outside().expect(200)).body as OutsideBody;
    expect(body.other_total).toBe(report.other_spent);
    expect(body.start).toBe(report.start);
    expect(body.end).toBe(report.end);
  });

  it.each([
    ['no period_type', ''],
    ['an unknown period_type', 'period_type=WEEKLY'],
    ['an invalid date', 'period_type=MONTHLY&date=2026-13-01'],
    [
      'date_from after date_to',
      'period_type=MONTHLY&date_from=2026-03-02&date_to=2026-03-01',
    ],
  ])('rejects %s with 400', async (_case, query) => {
    await outside(query).expect(400);
  });

  it("forbids another household's list", async () => {
    await outside('period_type=MONTHLY', stranger).expect(403);
  });

  it('requires a token', async () => {
    await http()
      .get(
        `/households/${user.householdId}/bills/outside-limits?period_type=MONTHLY`,
      )
      .expect(401);
  });

  it('leaves GET /bills/:id working', async () => {
    const res = await http()
      .get(`/households/${user.householdId}/bills/${mixedBill}`)
      .set('Authorization', auth(user))
      .expect(200);
    expect((res.body as { id: string }).id).toBe(mixedBill);
  });

  it('is documented in Swagger', async () => {
    const res = await http().get('/api-json').expect(200);
    const doc = res.body as {
      paths: Record<string, { get?: { parameters: { name: string }[] } }>;
      components: { schemas: Record<string, unknown> };
    };
    const op = doc.paths['/households/{hid}/bills/outside-limits']?.get;
    expect(op?.parameters.map((p) => p.name)).toEqual(
      expect.arrayContaining(['period_type', 'date', 'date_from', 'page']),
    );
    expect(doc.components.schemas).toHaveProperty(
      'BillsOutsideLimitsResponseDto',
    );
  });
});
