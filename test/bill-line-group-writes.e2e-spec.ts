import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { MikroORM, RequestContext } from '@mikro-orm/core';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  TestUser,
} from './utils/app';
import { Category } from '../src/entities/category.entity';
import { CategoryGroup } from '../src/entities/category-group.entity';
import { SubCategory } from '../src/entities/sub-category.entity';
import { BillCrudService } from '../src/modules/bill';
import type { BillDetailResponseDto } from '../src/modules/bill';
import { defined } from '../src/common/testing/defined';

type Line = BillDetailResponseDto['items'][number];

// A bill line takes a manual group on create, confirm and update (HAN-201):
// group_id omitted keeps it, null resets it to the category's group.
describe('Bill line group on writes (e2e)', () => {
  let app: NestExpressApplication;
  let user: TestUser;
  let userId: string;
  let food: string;
  let pets: string;
  let dairy: { categoryId: string; subId: string };
  let bakery: string;

  const http = (
    method: 'get' | 'post' | 'put' | 'delete',
    path: string,
    as: TestUser = user,
  ): request.Test =>
    request(app.getHttpServer())
      [method](`/households/${as.householdId}${path}`)
      .set('Authorization', `Bearer ${as.accessToken}`);

  const sql = (
    query: string,
    params: unknown[] = [],
  ): Promise<Record<string, unknown>[]> =>
    app.get(MikroORM).em.getConnection().execute(query, params, 'all');

  async function seedGroup(
    householdId: string,
    name: string,
  ): Promise<CategoryGroup> {
    const em = app.get(MikroORM).em.fork();
    const group = em.create(CategoryGroup, {
      name,
      household: householdId,
    } as never);
    await em.flush();
    return group;
  }

  async function seed(): Promise<void> {
    food = (await seedGroup(user.householdId, 'Food HAN201')).id;
    pets = (await seedGroup(user.householdId, 'Pets HAN201')).id;
    const em = app.get(MikroORM).em.fork();
    const category = em.create(Category, {
      name: 'Dairy HAN201',
      household: user.householdId,
      group: food,
    } as never);
    const sub = em.create(SubCategory, {
      name: 'Milk HAN201',
      category,
    } as never);
    const bakeryCategory = em.create(Category, {
      name: 'Bakery HAN201',
      household: user.householdId,
      group: food,
    } as never);
    await em.flush();
    dairy = { categoryId: category.id, subId: sub.id };
    bakery = bakeryCategory.id;
  }

  const items = (
    ...lines: Record<string, unknown>[]
  ): Record<string, unknown>[] =>
    lines.map((l) => ({ product_count: 1, amount: 1, ...l }));

  const create = (...lines: Record<string, unknown>[]): request.Test =>
    http('post', '/bills').send({
      bill_date: '2026-05-07',
      total_amount: lines.length,
      items: items(...lines),
    });

  const update = (
    billId: string,
    ...lines: Record<string, unknown>[]
  ): request.Test =>
    http('put', `/bills/${billId}`).send({
      total_amount: lines.length,
      items: items(...lines),
    });

  const created = async (
    ...lines: Record<string, unknown>[]
  ): Promise<BillDetailResponseDto> =>
    (await create(...lines).expect(201)).body as BillDetailResponseDto;

  const firstLine = (bill: BillDetailResponseDto): Line =>
    defined(bill.items[0]);

  const storedGroup = async (lineId: string): Promise<unknown> =>
    defined(
      await sql(`select group_id from bill_sub_categories where id = ?`, [
        lineId,
      ]),
    )[0]?.['group_id'];

  const draft = (): Promise<{ id: string; duplicate: boolean }> =>
    RequestContext.create(app.get(MikroORM).em, () =>
      app.get(BillCrudService).createDraftFromParsed(user.householdId, userId, {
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
            sub_category: { id: dairy.subId, name: 'x', category_name: 'x' },
            category: null,
            group: null,
            category_confidence: 0.9,
          },
        ],
      }),
    );

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    // Each test registers its own user; registration is rate-limited.
    resetThrottling(app);
    user = await registerUser(app, 'line-group-writes');
    ({ id: userId } = defined(
      (
        (await sql(`select id from users where email = ?`, [user.email])) as {
          id: string;
        }[]
      )[0],
    ));
    await seed();
  });

  it('create stores a manual group', async () => {
    const line = firstLine(
      await created({ sub_category_id: dairy.subId, group_id: pets }),
    );
    expect(line.group).toEqual({ id: pets, name: 'Pets HAN201', manual: true });
    expect(await storedGroup(line.id)).toBe(pets);
  });

  it('create accepts a group-only line named after the group', async () => {
    const res = await created({ group_id: pets });
    const line = firstLine(res);
    expect(line.category).toBeNull();
    expect(line.group).toEqual({ id: pets, name: 'Pets HAN201', manual: true });
    const [row] = await sql(
      `select raw_name from bill_sub_categories where id = ?`,
      [line.id],
    );
    expect(row?.['raw_name']).toBe('Pets HAN201');
  });

  it('create rejects a line with neither sub-category, category nor group', async () => {
    await create({}).expect(400);
    await create({ group_id: null }).expect(400);
  });

  it('update with items keeps the manual group when group_id is omitted', async () => {
    const bill = await created({
      sub_category_id: dairy.subId,
      group_id: pets,
    });
    const res = await update(bill.id, {
      id: firstLine(bill).id,
      category_id: bakery,
      raw_name: 'bread',
    }).expect(200);
    expect(firstLine(res.body as BillDetailResponseDto).group).toEqual({
      id: pets,
      name: 'Pets HAN201',
      manual: true,
    });
  });

  it('update with group_id null resets to the category group', async () => {
    const bill = await created({
      sub_category_id: dairy.subId,
      group_id: pets,
    });
    const lineId = firstLine(bill).id;
    const res = await update(bill.id, {
      id: lineId,
      sub_category_id: dairy.subId,
      group_id: null,
    }).expect(200);
    expect(firstLine(res.body as BillDetailResponseDto).group).toEqual({
      id: food,
      name: 'Food HAN201',
      manual: false,
    });
    expect(await storedGroup(lineId)).toBeNull();
  });

  it('a manual group equal to the category group stays manual', async () => {
    const bill = await created({
      sub_category_id: dairy.subId,
      group_id: food,
    });
    expect(firstLine(bill).group?.manual).toBe(true);

    await http('put', `/category-groups/${pets}/categories`)
      .send({ category_ids: [dairy.categoryId] })
      .expect(200);

    const res = await http('get', `/bills/${bill.id}`).expect(200);
    expect(firstLine(res.body as BillDetailResponseDto).group).toEqual({
      id: food,
      name: 'Food HAN201',
      manual: true,
    });
  });

  it('changing the category keeps the manual group', async () => {
    const bill = await created({
      sub_category_id: dairy.subId,
      group_id: pets,
    });
    const res = await update(bill.id, {
      id: firstLine(bill).id,
      category_id: bakery,
      group_id: pets,
    }).expect(200);
    const line = firstLine(res.body as BillDetailResponseDto);
    expect(line.category?.id).toBe(bakery);
    expect(line.group).toEqual({ id: pets, name: 'Pets HAN201', manual: true });
  });

  it('confirm stores a manual group and names a new group-only line after the group', async () => {
    const { id: billId } = await draft();
    const [draftLine] = await sql(
      `select id from bill_sub_categories where bill_id = ?`,
      [billId],
    );
    const res = await http('post', `/bills/${billId}/confirm`)
      .send({
        bill_date: '2026-05-07',
        total_amount: 2,
        items: items(
          {
            id: draftLine?.['id'],
            sub_category_id: dairy.subId,
            group_id: pets,
          },
          { group_id: pets },
        ),
      })
      .expect(200);
    const lines = (res.body as BillDetailResponseDto).items;
    expect(lines.map((l) => l.group)).toEqual([
      { id: pets, name: 'Pets HAN201', manual: true },
      { id: pets, name: 'Pets HAN201', manual: true },
    ]);
    const names = await sql(
      `select raw_name from bill_sub_categories where bill_id = ? and category_id is null`,
      [billId],
    );
    expect(names).toEqual([{ raw_name: 'Pets HAN201' }]);
  });

  it('confirm without group_id answers the kept manual group in full', async () => {
    const { id: billId } = await draft();
    const [draftLine] = await sql(
      `select id from bill_sub_categories where bill_id = ?`,
      [billId],
    );
    const lineId = draftLine?.['id'];
    await http('put', `/bills/${billId}`)
      .send({
        total_amount: 1,
        items: items({
          id: lineId,
          sub_category_id: dairy.subId,
          group_id: pets,
        }),
      })
      .expect(200);

    const res = await http('post', `/bills/${billId}/confirm`)
      .send({
        bill_date: '2026-05-07',
        total_amount: 1,
        items: items({ id: lineId, sub_category_id: dairy.subId }),
      })
      .expect(200);
    expect(firstLine(res.body as BillDetailResponseDto).group).toEqual({
      id: pets,
      name: 'Pets HAN201',
      manual: true,
    });
  });

  it('the same group on several lines is accepted', async () => {
    const bill = await created(
      { sub_category_id: dairy.subId, group_id: pets },
      { category_id: bakery, group_id: pets },
      { group_id: pets },
    );
    expect(bill.items.every((l) => l.group?.id === pets)).toBe(true);
  });

  it('a group of another household is rejected', async () => {
    const other = await registerUser(app, 'line-group-other');
    const foreign = await seedGroup(other.householdId, 'Foreign HAN201');
    await create({ sub_category_id: dairy.subId, group_id: foreign.id }).expect(
      400,
    );

    const bill = await created({ sub_category_id: dairy.subId });
    await update(bill.id, {
      id: firstLine(bill).id,
      sub_category_id: dairy.subId,
      group_id: foreign.id,
    }).expect(400);
    expect(await storedGroup(firstLine(bill).id)).toBeNull();
  });

  it('a deleted group is rejected', async () => {
    await http('delete', `/category-groups/${pets}`).expect(204);
    await create({ sub_category_id: dairy.subId, group_id: pets }).expect(400);
  });

  it('old requests without group_id answer as before', async () => {
    const bill = await created({ sub_category_id: dairy.subId });
    expect(firstLine(bill).group).toEqual({
      id: food,
      name: 'Food HAN201',
      manual: false,
    });
    const res = await update(bill.id, {
      id: firstLine(bill).id,
      sub_category_id: dairy.subId,
    }).expect(200);
    expect(firstLine(res.body as BillDetailResponseDto).group?.manual).toBe(
      false,
    );
  });
  describe('line shortcut', () => {
    const shortcut = (
      billId: string,
      body: Record<string, unknown>,
    ): request.Test => http('put', `/bills/${billId}`).send(body);

    it('sets a manual group on a one-line manual bill', async () => {
      const bill = await created({ sub_category_id: dairy.subId });
      const res = await shortcut(bill.id, { group_id: pets }).expect(200);
      expect(firstLine(res.body as BillDetailResponseDto).group).toEqual({
        id: pets,
        name: 'Pets HAN201',
        manual: true,
      });
    });

    it('group_id null resets the group', async () => {
      const bill = await created({
        sub_category_id: dairy.subId,
        group_id: pets,
      });
      const res = await shortcut(bill.id, { group_id: null }).expect(200);
      expect(firstLine(res.body as BillDetailResponseDto).group).toEqual({
        id: food,
        name: 'Food HAN201',
        manual: false,
      });
      expect(await storedGroup(firstLine(bill).id)).toBeNull();
    });

    it('a category change alone keeps the manual group', async () => {
      const bill = await created({
        sub_category_id: dairy.subId,
        group_id: pets,
      });
      const res = await shortcut(bill.id, { category_id: bakery }).expect(200);
      expect(firstLine(res.body as BillDetailResponseDto).group?.id).toBe(pets);
    });

    it('group_id with items is rejected', async () => {
      const bill = await created({ sub_category_id: dairy.subId });
      const res = await http('put', `/bills/${bill.id}`)
        .send({
          group_id: pets,
          total_amount: 1,
          items: items({
            id: firstLine(bill).id,
            sub_category_id: dairy.subId,
          }),
        })
        .expect(400);
      expect(JSON.stringify(res.body)).toContain('group_id');
    });

    it('group_id on a bill with two lines is rejected', async () => {
      const bill = await created(
        { sub_category_id: dairy.subId },
        { category_id: bakery },
      );
      await shortcut(bill.id, { group_id: pets }).expect(400);
    });

    it('a foreign group is rejected', async () => {
      const other = await registerUser(app, 'line-group-shortcut-other');
      const foreign = await seedGroup(other.householdId, 'Foreign HAN201');
      const bill = await created({ sub_category_id: dairy.subId });
      await shortcut(bill.id, { group_id: foreign.id }).expect(400);
      expect(await storedGroup(firstLine(bill).id)).toBeNull();
    });
  });
});
