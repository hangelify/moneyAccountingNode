import type { NestExpressApplication } from '@nestjs/platform-express';
import { MikroORM } from '@mikro-orm/postgresql';
import request from 'supertest';
import type { Test } from 'supertest';
import {
  createTestApp,
  registerUser,
  removeDefaultGroups,
  resetThrottling,
  TestUser,
} from './utils/app';
import type { CategoryGroupDto } from '../src/modules/category-group';

interface Grouped {
  id: string;
  name: string;
  group: { id: string; name: string } | null;
  sub_categories?: Grouped[];
}

// The group of a category in category and sub-category responses (HAN-192).
describe('Group in category responses (e2e)', () => {
  let app: NestExpressApplication;
  let user: TestUser;
  let ref: { id: string; name: string };
  let bread: string;
  let rye: string;

  function call(
    method: 'get' | 'post' | 'put' | 'delete',
    path: string,
    body?: object,
  ): Test {
    const req = request(app.getHttpServer())
      [method](`/households/${user.householdId}/${path}`)
      .set('Authorization', `Bearer ${user.accessToken}`);
    return body ? req.send(body) : req;
  }

  const sql = (query: string, params: unknown[]): Promise<unknown> =>
    app.get(MikroORM).em.getConnection().execute(query, params);

  async function get(path: string): Promise<Grouped> {
    return (await call('get', path).expect(200)).body as Grouped;
  }

  /** The item with this id in a list endpoint. */
  async function listed(path: string, id: string): Promise<Grouped> {
    const items = (await call('get', path).expect(200)).body as Grouped[];
    const item = items.find((i) => i.id === id);
    if (!item) throw new Error(`${id} is not in ${path}`);
    return item;
  }

  async function create(path: string, body: object): Promise<Grouped> {
    return (await call('post', path, body).expect(201)).body as Grouped;
  }

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(async () => {
    resetThrottling(app);
    user = await registerUser(app, 'group-in-responses');
    await removeDefaultGroups(app, user.householdId);
    const group = (
      await call('post', 'category-groups', {
        name: 'Groceries',
      }).expect(201)
    ).body as CategoryGroupDto;
    ref = { id: group.id, name: 'Groceries' };
    bread = (await create('categories', { name: 'Bread X' })).id;
    rye = (
      await create('sub-categories', { name: 'Rye X', category_id: bread })
    ).id;
    await sql('update categories set group_id = ? where id = ?', [
      group.id,
      bread,
    ]);
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /categories has the group, and null without one', async () => {
    const loose = await create('categories', { name: 'Loose X' });
    expect((await listed('categories', bread)).group).toEqual(ref);
    expect((await listed('categories', loose.id)).group).toBeNull();
  });

  it('GET /categories/:id has it on the category and its sub-categories', async () => {
    const body = await get(`categories/${bread}`);
    expect(body.group).toEqual(ref);
    expect(body.sub_categories?.map((s) => s.group)).toEqual([ref]);
  });

  it('PUT /categories/:id keeps it in the answer', async () => {
    const res = await call('put', `categories/${bread}`, {
      name: 'Bread Y',
    }).expect(200);
    expect(res.body).toMatchObject({ name: 'Bread Y', group: ref });
  });

  it('POST /categories and /categories/bulk answer group: null', async () => {
    expect((await create('categories', { name: 'New X' })).group).toBeNull();
    const res = await call('post', 'categories/bulk', {
      categories: [{ name: 'New Y' }],
    }).expect(201);
    expect((res.body as Grouped[]).map((c) => c.group)).toEqual([null]);
  });

  it('GET /sub-categories and /sub-categories/:id have the group of the category', async () => {
    expect((await listed('sub-categories', rye)).group).toEqual(ref);
    expect((await get(`sub-categories/${rye}`)).group).toEqual(ref);
  });

  it('POST, bulk POST and PUT of a sub-category answer the group of the category', async () => {
    const created = await create('sub-categories', {
      name: 'Wheat X',
      category_id: bread,
    });
    expect(created.group).toEqual(ref);

    const bulk = await call('post', 'sub-categories/bulk', {
      category_id: bread,
      sub_categories: [{ name: 'Oat X' }],
    }).expect(201);
    expect((bulk.body as Grouped[]).map((s) => s.group)).toEqual([ref]);

    const put = await call('put', `sub-categories/${rye}`, {
      name: 'Rye Y',
    }).expect(200);
    expect((put.body as Grouped).group).toEqual(ref);
  });

  it('is null everywhere after the group is deleted', async () => {
    await call('delete', `category-groups/${ref.id}`).expect(204);
    expect((await listed('categories', bread)).group).toBeNull();
    expect((await listed('sub-categories', rye)).group).toBeNull();
  });

  it('is null for a category that points to a deleted group', async () => {
    await sql('update category_groups set deleted_at = now() where id = ?', [
      ref.id,
    ]);
    expect((await listed('categories', bread)).group).toBeNull();
    expect((await listed('sub-categories', rye)).group).toBeNull();
  });
});
