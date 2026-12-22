import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { MikroORM, RequestContext } from '@mikro-orm/core';
import { randomUUID } from 'node:crypto';
import {
  createTestApp,
  registerUser,
  seedAiRequest,
  TestUser,
} from './utils/app';
import { Category } from '../src/entities/category.entity';
import { CategoryGroup } from '../src/entities/category-group.entity';
import { SubCategory } from '../src/entities/sub-category.entity';
import { BillCrudService } from '../src/modules/bill';
import type {
  BillDetailResponseDto,
  DraftListResponseDto,
} from '../src/modules/bill';
import { defined } from '../src/common/testing/defined';

// A bill line answers its group (HAN-201): its manual group, else the group of
// its category; `manual` tells the two apart.
describe('Bill line group in responses (e2e)', () => {
  let app: NestExpressApplication;
  let user: TestUser;
  let userId: string;
  let food: string;
  let pets: string;
  let dairy: { categoryId: string; subId: string };

  const http = (
    method: 'get' | 'post' | 'delete',
    path: string,
  ): request.Test =>
    request(app.getHttpServer())
      [method](`/households/${user.householdId}${path}`)
      .set('Authorization', `Bearer ${user.accessToken}`);

  const sql = (
    query: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> =>
    app.get(MikroORM).em.getConnection().execute(query, params, 'all');

  async function seed(): Promise<void> {
    const em = app.get(MikroORM).em.fork();
    const foodGroup = em.create(CategoryGroup, {
      name: 'Food HAN201',
      household: user.householdId,
    } as never);
    const petsGroup = em.create(CategoryGroup, {
      name: 'Pets HAN201',
      household: user.householdId,
    } as never);
    const category = em.create(Category, {
      name: 'Dairy HAN201',
      household: user.householdId,
      group: foodGroup,
    } as never);
    const sub = em.create(SubCategory, {
      name: 'Milk HAN201',
      category,
    } as never);
    await em.flush();
    food = foodGroup.id;
    pets = petsGroup.id;
    dairy = { categoryId: category.id, subId: sub.id };
  }

  async function createBill(
    item: Record<string, unknown> = { sub_category_id: dairy.subId },
  ): Promise<BillDetailResponseDto> {
    const res = await http('post', '/bills')
      .send({
        bill_date: '2026-05-07',
        total_amount: 1,
        items: [{ ...item, product_count: 1, amount: 1 }],
      })
      .expect(201);
    return res.body as BillDetailResponseDto;
  }

  const lineOf = async (
    billId: string,
  ): Promise<BillDetailResponseDto['items'][number]> =>
    defined(
      (
        (await http('get', `/bills/${billId}`).expect(200))
          .body as BillDetailResponseDto
      ).items[0],
    );

  const setManualGroup = (billId: string, groupId: string): Promise<unknown> =>
    sql(`update bill_sub_categories set group_id = ? where bill_id = ?`, [
      groupId,
      billId,
    ]);

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    user = await registerUser(app, 'line-group');
    ({ id: userId } = defined(
      (
        (await sql(`select id from users where email = ?`, [user.email])) as {
          id: string;
        }[]
      )[0],
    ));
    await seed();
  });

  it('detail shows the category group with manual false', async () => {
    const bill = await createBill();
    expect((await lineOf(bill.id)).group).toEqual({
      id: food,
      name: 'Food HAN201',
      manual: false,
    });
  });

  it('detail shows a manual group with manual true', async () => {
    const bill = await createBill();
    await setManualGroup(bill.id, pets);
    expect((await lineOf(bill.id)).group).toEqual({
      id: pets,
      name: 'Pets HAN201',
      manual: true,
    });
  });

  it('a line of a category without a group answers group null', async () => {
    await sql(`update categories set group_id = null where id = ?`, [
      dairy.categoryId,
    ]);
    const bill = await createBill();
    expect((await lineOf(bill.id)).group).toBeNull();
  });

  it('a deleted category group answers null', async () => {
    const bill = await createBill();
    // Soft-deleted only: the category keeps pointing at it.
    await sql(`update category_groups set deleted_at = now() where id = ?`, [
      food,
    ]);
    expect((await lineOf(bill.id)).group).toBeNull();
  });

  describe('drafts', () => {
    const draft = (
      aiRequestId: string,
      imageSha256: string,
    ): Promise<{ id: string; duplicate: boolean }> =>
      RequestContext.create(app.get(MikroORM).em, () =>
        app.get(BillCrudService).createDraftFromParsed(
          user.householdId,
          userId,
          {
            draft_id: '',
            market_name: 'Shop',
            bill_date: '2026-05-07',
            currency: 'EUR',
            total_amount: 1,
            fiscal_register_id: null,
            fiscal_receipt_number: null,
            purchase_time: null,
            items: [
              {
                name: 'milk',
                quantity: 1,
                unit: null,
                weight_kg: null,
                price_per_kg: null,
                final_price: 1,
                sub_category: {
                  id: dairy.subId,
                  name: 'x',
                  category_name: 'x',
                },
                category: null,
                group: null,
                category_confidence: 0.9,
              },
            ],
          },
          { aiRequestId, imageSha256 },
        ),
      );

    it('the drafts list shows the category group', async () => {
      const aiRequestId = randomUUID();
      await seedAiRequest(app, aiRequestId);
      await draft(aiRequestId, randomUUID().replace(/-/g, ''));

      const res = await http('get', '/bills/drafts').expect(200);
      const line = defined(
        defined((res.body as DraftListResponseDto).data[0]).items[0],
      );
      expect(line.group).toEqual({
        id: food,
        name: 'Food HAN201',
        manual: false,
      });
    });

    it('the draft of a photo shows the category group', async () => {
      const aiRequestId = randomUUID();
      const sha = randomUUID().replace(/-/g, '');
      await seedAiRequest(app, aiRequestId);
      await draft(aiRequestId, sha);

      const found = await RequestContext.create(app.get(MikroORM).em, () =>
        app.get(BillCrudService).findDraftByImageHash(user.householdId, sha),
      );
      expect(defined(found?.parsed.items[0]).group).toEqual({
        id: food,
        name: 'Food HAN201',
        manual: false,
      });
    });
  });
});
