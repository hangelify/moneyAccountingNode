import type { NestExpressApplication } from '@nestjs/platform-express';
import { MikroORM } from '@mikro-orm/postgresql';
import request from 'supertest';
import type { Test } from 'supertest';
import {
  createTestApp,
  registerUser,
  resetThrottling,
  TestUser,
} from './utils/app';
import type { CategoryBaseResponseDto } from '../src/modules/category';
import type {
  CategoryGroupDto,
  CategoryGroupListDto,
} from '../src/modules/category-group';
import { defined } from '../src/common/testing/defined';

// CRUD of a household's category groups (HAN-191).
describe('Category groups (e2e)', () => {
  let app: NestExpressApplication;
  let user: TestUser;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const auth = (): string => `Bearer ${user.accessToken}`;
  const groupsUrl = (): string =>
    `/households/${user.householdId}/category-groups`;
  const sql = (query: string, params: unknown[]): Promise<unknown> =>
    app.get(MikroORM).em.getConnection().execute(query, params);

  function postGroup(body: object): Test {
    return http().post(groupsUrl()).set('Authorization', auth()).send(body);
  }

  async function createGroup(name: string): Promise<CategoryGroupDto> {
    const res = await postGroup({ name }).expect(201);
    return res.body as CategoryGroupDto;
  }

  async function list(): Promise<CategoryGroupListDto> {
    const res = await http()
      .get(groupsUrl())
      .set('Authorization', auth())
      .expect(200);
    return res.body as CategoryGroupListDto;
  }

  async function categories(): Promise<CategoryBaseResponseDto[]> {
    const res = await http()
      .get(`/households/${user.householdId}/categories`)
      .set('Authorization', auth())
      .expect(200);
    return res.body as CategoryBaseResponseDto[];
  }

  async function postCategory(name: string): Promise<string> {
    const res = await http()
      .post(`/households/${user.householdId}/categories`)
      .set('Authorization', auth())
      .send({ name })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  const setGroup = (
    categoryId: string,
    groupId: string | null,
  ): Promise<unknown> =>
    sql('update categories set group_id = ? where id = ?', [
      groupId,
      categoryId,
    ]);

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(async () => {
    // A fresh household per test; registration is rate-limited.
    resetThrottling(app);
    user = await registerUser(app, 'groups');
  });

  afterAll(async () => {
    await app.close();
  });

  describe('POST', () => {
    it('creates a group at sort_order 0 with no template key', async () => {
      const res = await postGroup({ name: 'Groceries' }).expect(201);
      expect(res.body).toMatchObject({
        name: 'Groceries',
        sort_order: 0,
        template_key: null,
      });
      expect((res.body as CategoryGroupDto).id).toEqual(expect.any(String));
    });

    it('puts a group without sort_order after the last one', async () => {
      await createGroup('Groceries');
      const home = await createGroup('Home');
      expect(home.sort_order).toBe(1);
    });

    it('keeps an explicit sort_order', async () => {
      await createGroup('Groceries');
      const res = await postGroup({ name: 'First', sort_order: 0 }).expect(201);
      expect((res.body as CategoryGroupDto).sort_order).toBe(0);
    });

    it('stores the name trimmed', async () => {
      const group = await createGroup('  Pets  ');
      expect(group.name).toBe('Pets');
    });

    it.each([['groceries'], ['  Groceries ']])(
      'answers 409 for a duplicate name %p',
      async (name) => {
        await createGroup('Groceries');
        await postGroup({ name }).expect(409);
      },
    );

    it.each([
      ['an empty name', { name: '' }],
      ['a name of spaces', { name: '   ' }],
      ['a 41-character name', { name: 'a'.repeat(41) }],
      ['a line break', { name: 'a\nb' }],
      ['a zero-width space', { name: 'a​b' }],
      ['a negative sort_order', { name: 'x', sort_order: -1 }],
      ['a fractional sort_order', { name: 'x', sort_order: 1.5 }],
      ['a template_key', { name: 'x', template_key: 'x' }],
    ])('answers 400 for %s', async (_label, body) => {
      await postGroup(body).expect(400);
    });

    it('accepts a 40-character name', async () => {
      await postGroup({ name: 'a'.repeat(40) }).expect(201);
    });
  });

  describe('GET', () => {
    it('lists groups by sort_order, then name, with empty categories', async () => {
      await createGroup('Groceries');
      await createGroup('Home');
      await postGroup({ name: 'First', sort_order: 0 }).expect(201);

      const { groups } = await list();
      expect(groups.map((g) => g.name)).toEqual(['First', 'Groceries', 'Home']);
      expect(groups.every((g) => g.categories.length === 0)).toBe(true);
    });

    it('lists every live category as ungrouped, in the order of GET /categories', async () => {
      // Both order by name in the database, so the collation is the same.
      const expected = (await categories()).map((c) => ({
        id: c.id,
        name: c.name,
      }));

      const { ungrouped } = await list();
      expect(ungrouped).toEqual(expected);
    });

    it('lists a grouped category under its group, not as ungrouped', async () => {
      const group = await createGroup('Groceries');
      const bread = await postCategory('Bread X');
      await setGroup(bread, group.id);

      const { groups, ungrouped } = await list();
      expect(defined(groups[0]).categories).toEqual([
        { id: bread, name: 'Bread X' },
      ]);
      expect(ungrouped.map((c) => c.id)).not.toContain(bread);
    });

    it('lists a deleted category nowhere', async () => {
      const group = await createGroup('Groceries');
      const gone = await postCategory('Gone X');
      await setGroup(gone, group.id);
      await http()
        .delete(`/households/${user.householdId}/categories/${gone}`)
        .set('Authorization', auth())
        .expect(204);

      const { groups, ungrouped } = await list();
      expect(defined(groups[0]).categories).toEqual([]);
      expect(ungrouped.map((c) => c.id)).not.toContain(gone);
    });
  });
});
