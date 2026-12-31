import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  TestUser,
} from './utils/app';
import { BankImportsClient } from './utils/bank-imports';

// The list of a household's shops with the category each remembers (HAN-297).
describe('Markets (e2e)', () => {
  let app: NestExpressApplication;
  let data: BankImportsClient;
  let user: TestUser;

  beforeAll(async () => {
    app = await createTestApp();
    data = new BankImportsClient(app);
  });

  beforeEach(async () => {
    resetThrottling(app);
    user = await registerUser(app, 'markets');
  });

  afterAll(async () => {
    await app.close();
  });

  it('lists markets with their categories', async () => {
    const household_id = user.householdId;
    const category = await data.insert('categories', {
      household_id,
      name: 'Markets food',
    });
    const linella = await data.insert('markets', {
      household_id,
      name: 'Linella',
      category_id: category,
      category_source: 'user',
      category_set_at: '2026-06-01T00:00:00Z',
    });
    const zara = await data.insert('markets', { household_id, name: 'Zara' });
    await data.insert('bills', {
      household_id,
      market_id: linella,
      amount: '55.69',
      bill_date: '2026-06-05',
      status: 'confirmed',
    });

    const res = await request(app.getHttpServer())
      .get(`/households/${household_id}/markets`)
      .set('Authorization', `Bearer ${user.accessToken}`)
      .expect(200);

    expect(res.body).toMatchObject([
      {
        id: linella,
        name: 'Linella',
        created_at: expect.any(String) as string,
        bill_count: 1,
        category: {
          category_id: category,
          sub_category_id: null,
          source: 'user',
          confidence: null,
        },
      },
      {
        id: zara,
        name: 'Zara',
        created_at: expect.any(String) as string,
        bill_count: 0,
        category: null,
      },
    ]);
  });

  it('documents the category of the list only', () => {
    const { paths, components } = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    const schemaOf = (
      path: string,
      method: 'get' | 'put' | 'post',
      status: number,
    ): unknown => {
      const answer =
        paths[`/households/{hid}/markets${path}`]?.[method]?.responses[status];
      return answer && 'content' in answer
        ? answer.content?.['application/json']?.schema
        : undefined;
    };
    const ref = (name: string): unknown => ({
      $ref: `#/components/schemas/${name}`,
    });

    expect(schemaOf('', 'get', 200)).toEqual({
      type: 'array',
      items: ref('MarketListItemDto'),
    });
    expect(components?.schemas?.['MarketListItemDto']).toMatchObject({
      properties: {
        id: {},
        category: { nullable: true },
      },
      required: expect.arrayContaining(['id', 'category']) as string[],
    });

    expect(schemaOf('', 'post', 201)).toEqual(ref('MarketResponseDto'));
    expect(schemaOf('/{id}', 'get', 200)).toEqual(ref('MarketResponseDto'));
    expect(schemaOf('/{id}', 'put', 200)).toEqual(ref('MarketResponseDto'));
    expect(components?.schemas?.['MarketResponseDto']).not.toHaveProperty(
      'properties.category',
    );
  });
});
