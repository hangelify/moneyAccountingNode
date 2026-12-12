import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { MikroORM } from '@mikro-orm/core';
import {
  createTestApp,
  registerUser,
  removeDefaultGroups,
  resetThrottling,
  TestUser,
} from './utils/app';
import type {
  CategoryLimitDto,
  LimitReportCategoryDto,
  LimitReportDto,
  LimitReportGroupDto,
} from '../src/modules/category-limit';
import { todayIsoDate } from '../src/common/utils/calendar-date';
import { limitPeriodEnd } from '../src/common/utils/period-range';
import { LimitPeriodType } from '../src/types/limit-period-type.enum';

describe('Category limits (e2e)', () => {
  let app: NestExpressApplication;
  let user: TestUser;
  let categoryId: string;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const auth = (u: TestUser): string => `Bearer ${u.accessToken}`;
  const base = (): string => `/households/${user.householdId}/category-limits`;

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(async () => {
    resetThrottling(app);
    user = await registerUser(app, 'limits');
    const res = await http()
      .post(`/households/${user.householdId}/categories`)
      .set('Authorization', auth(user))
      .send({ name: 'Food' })
      .expect(201);
    categoryId = (res.body as { id: string }).id;
  });

  afterAll(async () => {
    await app.close();
  });

  const create = (body: object): request.Test =>
    http().post(base()).set('Authorization', auth(user)).send(body);

  it('creates a limit open from the start of the current period', async () => {
    const res = await create({
      category_id: categoryId,
      period_type: 'MONTHLY',
      amount: 300,
    }).expect(201);
    const body = res.body as CategoryLimitDto;
    expect(body).toMatchObject({
      category_id: categoryId,
      category_name: 'Food',
      category_archived: false,
      period_type: 'MONTHLY',
      amount: 300,
      currency: 'EUR',
      effective_to: null,
    });
    expect(body.effective_from).toMatch(/^\d{4}-\d{2}-01$/);

    // `report` is matched before the `:categoryId` routes.
    const report = await http()
      .get(`${base()}/report?period_type=MONTHLY`)
      .set('Authorization', auth(user))
      .expect(200);
    const reported = report.body as LimitReportDto;
    expect(reported.start).toBe(body.effective_from);
    expect(reported.categories).toMatchObject([
      { category_id: categoryId, base_limit: 300, carried_in: 0, spent: 0 },
    ]);

    // The current period can be marked; the answer is the next period's row.
    const carry = (body: object): request.Test =>
      http()
        .put(`${base()}/${categoryId}/carry-over`)
        .set('Authorization', auth(user))
        .send({ period_type: 'MONTHLY', carry_over: false, ...body });
    const marked = await carry({ period_start: body.effective_from }).expect(
      200,
    );
    expect(marked.body as LimitReportCategoryDto).toMatchObject({
      category_id: categoryId,
      carried_in: 0,
      limit: 300,
    });
    for (const bad of [
      { period_start: body.effective_from.replace(/01$/, '02') },
      { period_start: reported.end },
      { period_start: body.effective_from, carry_over: 'no' },
    ]) {
      await carry(bad).expect(400);
    }
  });

  it('answers 409 when the category already has a limit', async () => {
    const body = { category_id: categoryId, period_type: 'MONTHLY', amount: 1 };
    await create(body).expect(201);
    await create(body).expect(409);
  });

  it.each([
    ['a zero amount', { amount: 0 }],
    ['an amount with 3 decimals', { amount: 1.005 }],
    ['an unknown period type', { period_type: 'WEEKLY' }],
    ['a currency in the body', { currency: 'USD' }],
  ])('answers 400 for %s', async (_label, patch) => {
    await create({
      category_id: categoryId,
      period_type: 'MONTHLY',
      amount: 10,
      ...patch,
    }).expect(400);
  });

  it('answers 404 for a category of no household of the user', async () => {
    await create({
      category_id: '123e4567-e89b-42d3-a456-426614174000',
      period_type: 'MONTHLY',
      amount: 10,
    }).expect(404);
  });

  it('replaces, lists with history, and removes a limit', async () => {
    // The yearly version is moved into last year, so the monthly one that
    // replaces it starts later whatever today is: the yearly version is
    // closed, not rewritten (or dropped in January), and stays as history.
    await create({
      category_id: categoryId,
      period_type: 'YEARLY',
      amount: 300,
    }).expect(201);
    const lastYear = String(Number(todayIsoDate().slice(0, 4)) - 1);
    await app
      .get(MikroORM)
      .em.getConnection()
      .execute(
        'update category_limits set effective_from = ? where category_id = ?',
        [`${lastYear}-01-01`, categoryId],
      );

    const put = await http()
      .put(`${base()}/${categoryId}`)
      .set('Authorization', auth(user))
      .send({ period_type: 'MONTHLY', amount: 450 })
      .expect(200);
    const replaced = put.body as CategoryLimitDto;
    expect(replaced.amount).toBe(450);

    const current = await http()
      .get(base())
      .set('Authorization', auth(user))
      .expect(200);
    expect((current.body as CategoryLimitDto[]).map((l) => l.amount)).toEqual([
      450,
    ]);

    const history = await http()
      .get(`${base()}?include_history=true`)
      .set('Authorization', auth(user))
      .expect(200);
    expect(history.body as CategoryLimitDto[]).toHaveLength(2);

    await http()
      .get(`${base()}?include_history=maybe`)
      .set('Authorization', auth(user))
      .expect(400);
    for (const qs of [
      '',
      '?period_type=WEEKLY',
      '?period_type=MONTHLY&date=2026-02-30',
    ]) {
      await http()
        .get(`${base()}/report${qs}`)
        .set('Authorization', auth(user))
        .expect(400);
    }

    const del = await http()
      .delete(`${base()}/${categoryId}`)
      .set('Authorization', auth(user))
      .expect(200);
    expect((del.body as CategoryLimitDto).effective_to).toBe(
      limitPeriodEnd(LimitPeriodType.MONTHLY, replaced.effective_from),
    );

    await http()
      .put(`${base()}/${categoryId}`)
      .set('Authorization', auth(user))
      .send({ period_type: 'MONTHLY', amount: 1 })
      .expect(404);
  });

  describe('of a group', () => {
    let groupId: string;

    beforeEach(async () => {
      await removeDefaultGroups(app, user.householdId);
      const res = await http()
        .post(`/households/${user.householdId}/category-groups`)
        .set('Authorization', auth(user))
        .send({ name: 'Groceries' })
        .expect(201);
      groupId = (res.body as { id: string }).id;
    });

    const call = (
      method: 'post' | 'put' | 'delete',
      id: string,
      body?: object,
    ): request.Test =>
      http()
        [method](`${base()}/groups/${id}`)
        .set('Authorization', auth(user))
        .send(body);

    const list = async (query = ''): Promise<CategoryLimitDto[]> => {
      const res = await http()
        .get(`${base()}${query}`)
        .set('Authorization', auth(user))
        .expect(200);
      return res.body as CategoryLimitDto[];
    };

    const limit = { period_type: 'MONTHLY', amount: 400 };

    it('reports the group and marks its period "do not carry over"', async () => {
      await call('post', groupId, limit).expect(201);
      const report = await http()
        .get(`${base()}/report?period_type=MONTHLY`)
        .set('Authorization', auth(user))
        .expect(200);
      const reported = report.body as LimitReportDto;
      expect(reported.groups).toMatchObject([
        {
          target: { type: 'group', id: groupId, name: 'Groceries' },
          base_limit: 400,
          spent: 0,
          categories: [],
        },
      ]);

      const carry = (id: string): request.Test =>
        http()
          .put(`${base()}/groups/${id}/carry-over`)
          .set('Authorization', auth(user))
          .send({
            period_type: 'MONTHLY',
            period_start: reported.start,
            carry_over: false,
          });
      const marked = await carry(groupId).expect(200);
      expect(marked.body as LimitReportGroupDto).toMatchObject({
        target: { type: 'group', id: groupId },
        limit: 400,
      });

      // A group of another household is not found in this one.
      const other = await registerUser(app, 'other-group');
      const res = await http()
        .post(`/households/${other.householdId}/category-groups`)
        .set('Authorization', auth(other))
        .send({ name: 'Theirs' })
        .expect(201);
      await carry((res.body as { id: string }).id).expect(404);
    });

    it('sets, lists, replaces and removes a limit of a group', async () => {
      await create({ category_id: categoryId, ...limit }).expect(201);
      const post = await call('post', groupId, limit).expect(201);
      const created = post.body as CategoryLimitDto;
      const target = { type: 'group', id: groupId, name: 'Groceries' };
      expect(created).toMatchObject({
        target,
        category_id: null,
        category_name: null,
        category_archived: null,
        amount: 400,
        effective_to: null,
      });
      await call('post', groupId, limit).expect(409);

      expect((await list()).map((l) => l.target)).toEqual([
        target,
        { type: 'category', id: categoryId, name: 'Food' },
      ]);

      const put = await call('put', groupId, { ...limit, amount: 450 });
      expect(put.status).toBe(200);
      expect(put.body).toMatchObject({ target, amount: 450 });

      const del = await call('delete', groupId).expect(200);
      const removed = del.body as CategoryLimitDto;
      expect(removed.target).toEqual(target);
      expect(removed.effective_to).toBe(
        limitPeriodEnd(LimitPeriodType.MONTHLY, removed.effective_from),
      );
      await call('put', groupId, limit).expect(404);
    });

    it('stops listing the limit of a group once it is deleted', async () => {
      await call('post', groupId, limit).expect(201);
      expect(await list()).toHaveLength(1);

      await http()
        .delete(`/households/${user.householdId}/category-groups/${groupId}`)
        .set('Authorization', auth(user))
        .expect(204);

      expect(await list()).toEqual([]);
      expect(await list('?include_history=true')).toEqual([]);
      await call('post', groupId, limit).expect(404);
    });

    it('answers 400 for a bad body', async () => {
      for (const patch of [
        { amount: 0 },
        { period_type: 'WEEKLY' },
        { category_id: categoryId },
        { currency: 'USD' },
      ]) {
        await call('post', groupId, { ...limit, ...patch }).expect(400);
        await call('put', groupId, { ...limit, ...patch }).expect(400);
      }
      expect(await list()).toEqual([]);
    });

    describe('whose category is limited too', () => {
      interface Conflict {
        reason: string;
        conflicts: CategoryLimitDto[];
      }

      beforeEach(async () => {
        await http()
          .put(
            `/households/${user.householdId}/category-groups/${groupId}/categories`,
          )
          .set('Authorization', auth(user))
          .send({ category_ids: [categoryId] })
          .expect(200);
      });

      it('answers 409 with the limits in the way, then replaces them', async () => {
        await create({ category_id: categoryId, ...limit }).expect(201);
        const ofCategory = await list();

        const res = await call('post', groupId, limit).expect(409);
        expect(res.body).toEqual({
          statusCode: 409,
          message: 'Categories of the group have limits',
          reason: 'group_has_category_limits',
          conflicts: ofCategory,
        });

        const { conflicts } = res.body as Conflict;
        await call('post', groupId, {
          ...limit,
          replace_limit_ids: conflicts.map((l) => l.id.toUpperCase()),
        }).expect(201);
        expect((await list()).map((l) => l.target.type)).toEqual(['group']);
      });

      it('does the same for a limit of the category', async () => {
        await call('post', groupId, limit).expect(201);
        const body = { category_id: categoryId, ...limit };

        const res = await create(body).expect(409);
        const { reason, conflicts } = res.body as Conflict;
        expect(reason).toBe('category_in_limited_group');

        await create({
          ...body,
          replace_limit_ids: conflicts.map((l) => l.id),
        }).expect(201);
        expect((await list()).map((l) => l.target.type)).toEqual(['category']);
        await http()
          .put(`${base()}/${categoryId}`)
          .set('Authorization', auth(user))
          .send({ ...limit, amount: 5, replace_limit_ids: [] })
          .expect(200);
      });

      it('replaces on PUT as well', async () => {
        await create({ category_id: categoryId, ...limit }).expect(201);
        // Such a pair is only possible past the API.
        await app
          .get(MikroORM)
          .em.getConnection()
          .execute(
            `insert into category_limits (household_id, group_id, period_type, amount, currency, effective_from)
             select household_id, ?, period_type, amount, currency, effective_from
             from category_limits where category_id = ?`,
            [groupId, categoryId],
          );
        const body = { ...limit, amount: 450 };

        const ofGroup = await call('put', groupId, body).expect(409);
        await http()
          .put(`${base()}/${categoryId}`)
          .set('Authorization', auth(user))
          .send(body)
          .expect(409);

        const { conflicts } = ofGroup.body as Conflict;
        await call('put', groupId, {
          ...body,
          replace_limit_ids: conflicts.map((l) => l.id),
        }).expect(200);
        expect((await list()).map((l) => [l.target.type, l.amount])).toEqual([
          ['group', 450],
        ]);
      });
    });

    it('answers 400 for bad replace_limit_ids', async () => {
      const id = '123e4567-e89b-42d3-a456-426614174000';
      for (const replace_limit_ids of [
        id,
        ['abc'],
        [id, id],
        Array.from({ length: 1001 }, () => randomUUID()),
      ]) {
        await call('post', groupId, { ...limit, replace_limit_ids }).expect(
          400,
        );
      }
      expect(await list()).toEqual([]);
    });

    it('answers 404 for a category id', async () => {
      const notFound = {
        message: `Category group with ID ${categoryId} not found`,
      };
      for (const method of ['post', 'put', 'delete'] as const) {
        const body = method === 'delete' ? undefined : limit;
        const res = await call(method, categoryId, body).expect(404);
        expect(res.body).toMatchObject(notFound);
      }
      // And a group id where a category is expected.
      const notACategory = { message: `Category with ID ${groupId} not found` };
      const post = await create({ category_id: groupId, ...limit }).expect(404);
      expect(post.body).toMatchObject(notACategory);
      const put = await http()
        .put(`${base()}/${groupId}`)
        .set('Authorization', auth(user))
        .send(limit)
        .expect(404);
      expect(put.body).toMatchObject(notACategory);
      expect(await list('?include_history=true')).toEqual([]);
    });
  });

  it('answers 403 for a household the user is not a member of', async () => {
    const other = await registerUser(app, 'stranger');
    await http()
      .get(`/households/${other.householdId}/category-limits`)
      .set('Authorization', auth(user))
      .expect(403);
    await http()
      .get(
        `/households/${other.householdId}/category-limits/report?period_type=MONTHLY`,
      )
      .set('Authorization', auth(user))
      .expect(403);
    await http()
      .put(
        `/households/${other.householdId}/category-limits/${categoryId}/carry-over`,
      )
      .set('Authorization', auth(user))
      .send({
        period_type: 'MONTHLY',
        period_start: '2026-01-01',
        carry_over: false,
      })
      .expect(403);
  });
});
