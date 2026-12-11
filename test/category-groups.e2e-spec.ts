import { randomUUID } from 'node:crypto';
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

  function putGroup(id: string, body: object): Test {
    return http()
      .put(`${groupsUrl()}/${id}`)
      .set('Authorization', auth())
      .send(body);
  }

  function deleteGroup(id: string): Test {
    return http().delete(`${groupsUrl()}/${id}`).set('Authorization', auth());
  }

  function putCategories(groupId: string, category_ids: unknown): Test {
    return http()
      .put(`${groupsUrl()}/${groupId}/categories`)
      .set('Authorization', auth())
      .send({ category_ids });
  }

  function takeOut(groupId: string, categoryId: string): Test {
    return http()
      .delete(`${groupsUrl()}/${groupId}/categories/${categoryId}`)
      .set('Authorization', auth());
  }

  async function deleteCategory(id: string): Promise<void> {
    await http()
      .delete(`/households/${user.householdId}/categories/${id}`)
      .set('Authorization', auth())
      .expect(204);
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

  /** The category as GET /categories shows it. */
  async function category(id: string): Promise<CategoryBaseResponseDto> {
    return defined((await categories()).find((c) => c.id === id));
  }

  /** The ids of a group's categories. */
  async function members(groupId: string): Promise<string[]> {
    const group = (await list()).groups.find((g) => g.id === groupId);
    return defined(group).categories.map((c) => c.id);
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
    await removeDefaultGroups(app, user.householdId);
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

    it('answers 400 for 41 code points that end in an emoji variation sequence', async () => {
      await postGroup({ name: 'a'.repeat(39) + '\u2764\uFE0F' }).expect(400);
    });

    it('accepts 40 code points that end in an emoji variation sequence', async () => {
      await postGroup({ name: 'a'.repeat(38) + '\u2764\uFE0F' }).expect(201);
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

  describe('PUT', () => {
    it('renames a group and keeps its sort_order', async () => {
      await createGroup('Groceries');
      const home = await createGroup('Home');
      const res = await putGroup(home.id, { name: 'Food' }).expect(200);
      expect(res.body).toMatchObject({
        id: home.id,
        name: 'Food',
        sort_order: 1,
      });
    });

    it('moves a group and keeps its name', async () => {
      const groceries = await createGroup('Groceries');
      await createGroup('Home');
      const res = await putGroup(groceries.id, { sort_order: 5 }).expect(200);
      expect(res.body).toMatchObject({ name: 'Groceries', sort_order: 5 });
      expect((await list()).groups.map((g) => g.name)).toEqual([
        'Home',
        'Groceries',
      ]);
    });

    it('stores a new name trimmed', async () => {
      const food = await createGroup('Food');
      const res = await putGroup(food.id, { name: '  Pets ' }).expect(200);
      expect((res.body as CategoryGroupDto).name).toBe('Pets');
    });

    it('renames a group to its own name in another case', async () => {
      const food = await createGroup('Food');
      const res = await putGroup(food.id, { name: 'FOOD' }).expect(200);
      expect((res.body as CategoryGroupDto).name).toBe('FOOD');
    });

    it("answers 409 for another group's name", async () => {
      await createGroup('Home');
      const food = await createGroup('Food');
      await putGroup(food.id, { name: 'home' }).expect(409);
    });

    it('changes nothing for an empty body', async () => {
      const food = await createGroup('Food');
      const res = await putGroup(food.id, {}).expect(200);
      expect(res.body).toMatchObject({ name: 'Food', sort_order: 0 });
    });

    it.each([
      ['a null name', { name: null }],
      ['a null sort_order', { sort_order: null }],
    ])('answers 400 for %s', async (_label, body) => {
      const food = await createGroup('Food');
      await putGroup(food.id, body).expect(400);
    });

    it('answers 400 for a name with a line break', async () => {
      const food = await createGroup('Food');
      await putGroup(food.id, { name: 'a\nb' }).expect(400);
    });

    it('answers 404 for an unknown or deleted group', async () => {
      const food = await createGroup('Food');
      await deleteGroup(food.id).expect(204);
      await putGroup(food.id, { name: 'x' }).expect(404);
      await putGroup(randomUUID(), { name: 'x' }).expect(404);
    });
  });

  describe('DELETE', () => {
    it('removes the group and leaves its categories ungrouped', async () => {
      const group = await createGroup('Groceries');
      const bread = await postCategory('Bread X');
      await setGroup(bread, group.id);

      await deleteGroup(group.id).expect(204);

      const { groups, ungrouped } = await list();
      expect(groups).toEqual([]);
      expect(ungrouped).toContainEqual({ id: bread, name: 'Bread X' });
      const rows = (await sql('select group_id from categories where id = ?', [
        bread,
      ])) as { group_id: string | null }[];
      expect(rows).toEqual([{ group_id: null }]);
    });

    it('changes updated_at of the categories it ungroups', async () => {
      const group = await createGroup('Groceries');
      const bread = await postCategory('Bread X');
      await setGroup(bread, group.id);
      const before = (await category(bread)).updated_at;

      await deleteGroup(group.id).expect(204);

      expect((await category(bread)).updated_at).not.toBe(before);
    });

    it('frees the name of a deleted group', async () => {
      const group = await createGroup('Groceries');
      await deleteGroup(group.id).expect(204);
      await postGroup({ name: 'Groceries' }).expect(201);
    });

    it('answers 404 for an unknown or deleted group', async () => {
      const group = await createGroup('Groceries');
      await deleteGroup(group.id).expect(204);
      await deleteGroup(group.id).expect(404);
      await deleteGroup(randomUUID()).expect(404);
    });
  });

  describe('PUT :id/categories', () => {
    it('adds ungrouped categories and keeps the ones already there', async () => {
      const group = await createGroup('Groceries');
      const dairy = await postCategory('Dairy X');
      const fruits = await postCategory('Fruits X');
      const bread = await postCategory('Bread X');
      await setGroup(dairy, group.id);

      const res = await putCategories(group.id, [fruits, bread]).expect(200);

      const body = res.body as CategoryGroupListDto['groups'][number];
      expect(body).toEqual({
        id: group.id,
        name: 'Groceries',
        sort_order: 0,
        template_key: null,
        created_at: group.created_at,
        updated_at: group.updated_at,
        categories: [
          { id: bread, name: 'Bread X' },
          { id: dairy, name: 'Dairy X' },
          { id: fruits, name: 'Fruits X' },
        ],
      });
      expect((await list()).groups).toEqual([body]);
    });

    it('moves a category out of its old group', async () => {
      const food = await createGroup('Food');
      const pets = await createGroup('Pets');
      const bread = await postCategory('Bread X');
      await putCategories(food.id, [bread]).expect(200);

      await putCategories(pets.id, [bread]).expect(200);

      expect(await members(food.id)).toEqual([]);
      expect(await members(pets.id)).toEqual([bread]);
    });

    it('changes updated_at of a moved category only', async () => {
      const group = await createGroup('Groceries');
      const bread = await postCategory('Bread X');
      const fruits = await postCategory('Fruits X');
      const created = (await category(bread)).updated_at;

      await putCategories(group.id, [bread]).expect(200);
      const moved = (await category(bread)).updated_at;
      expect(moved).not.toBe(created);

      await putCategories(group.id, [bread, fruits]).expect(200);
      expect((await category(bread)).updated_at).toBe(moved);
      expect((await members(group.id)).sort()).toEqual([bread, fruits].sort());
    });

    it('accepts an id in upper case', async () => {
      const group = await createGroup('Groceries');
      const bread = await postCategory('Bread X');
      await putCategories(group.id, [bread.toUpperCase()]).expect(200);
      expect(await members(group.id)).toEqual([bread]);
    });

    it.each([
      ['an unknown', (): Promise<string> => Promise.resolve(randomUUID())],
      [
        'a deleted',
        async (): Promise<string> => {
          const id = await postCategory('Gone X');
          await deleteCategory(id);
          return id;
        },
      ],
      [
        "another household's",
        async (): Promise<string> => {
          const mine = user;
          user = await registerUser(app, 'groups-stranger');
          const id = await postCategory('Foreign X');
          user = mine;
          return id;
        },
      ],
    ])('answers 404 for %s category and moves nothing', async (_l, make) => {
      const group = await createGroup('Groceries');
      const bread = await postCategory('Bread X');
      const bad = await make();

      const res = await putCategories(group.id, [bread, bad]).expect(404);

      const { message } = res.body as { message: string };
      expect(message).toContain(bad);
      expect(message).not.toContain(bread);
      expect(await members(group.id)).toEqual([]);
    });

    it('answers 409 for a limited category, then moves it', async () => {
      const group = await createGroup('Groceries');
      const bread = await postCategory('Bread X');
      const limit = { period_type: 'MONTHLY', amount: 100 };
      const limitsUrl = `/households/${user.householdId}/category-limits`;
      for (const [url, body] of [
        [limitsUrl, { ...limit, category_id: bread }],
        [`${limitsUrl}/groups/${group.id}`, limit],
      ] as const) {
        await http()
          .post(url)
          .set('Authorization', auth())
          .send(body)
          .expect(201);
      }

      const res = await putCategories(group.id, [bread]).expect(409);

      const { reason, conflicts } = res.body as {
        reason: string;
        conflicts: { id: string; target: { id: string } }[];
      };
      expect(reason).toBe('move_conflicts_with_group_limit');
      expect(conflicts.map((l) => l.target.id)).toEqual([bread]);
      expect(await members(group.id)).toEqual([]);

      await http()
        .put(`${groupsUrl()}/${group.id}/categories`)
        .set('Authorization', auth())
        .send({
          category_ids: [bread],
          replace_limit_ids: conflicts.map((l) => l.id),
        })
        .expect(200);
      expect(await members(group.id)).toEqual([bread]);
    });

    it('answers 404 for an unknown or deleted group', async () => {
      const bread = await postCategory('Bread X');
      const group = await createGroup('Groceries');
      await deleteGroup(group.id).expect(204);
      for (const id of [group.id, randomUUID()]) {
        const res = await putCategories(id, [bread]).expect(404);
        expect((res.body as { message: string }).message).toBe(
          `Category group with ID ${id} not found`,
        );
      }
    });

    const repeated = randomUUID();
    it.each([
      ['an empty list', []],
      ['101 ids', Array.from({ length: 101 }, () => randomUUID())],
      ['a repeated id', [repeated, repeated]],
      ['a non-uuid', ['abc']],
      ['no list', undefined],
    ])('answers 400 for %s', async (_label, ids) => {
      const group = await createGroup('Groceries');
      await putCategories(group.id, ids).expect(400);
    });
  });

  describe('DELETE :id/categories/:categoryId', () => {
    it('makes the category ungrouped and keeps the others', async () => {
      const group = await createGroup('Groceries');
      const bread = await postCategory('Bread X');
      const dairy = await postCategory('Dairy X');
      await putCategories(group.id, [bread, dairy]).expect(200);

      await takeOut(group.id, bread).expect(204);

      expect(await members(group.id)).toEqual([dairy]);
      expect((await list()).ungrouped.map((c) => c.id)).toContain(bread);
    });

    it('answers 404 for a category of another group and leaves it there', async () => {
      const food = await createGroup('Food');
      const pets = await createGroup('Pets');
      const bread = await postCategory('Bread X');
      await putCategories(food.id, [bread]).expect(200);

      const res = await takeOut(pets.id, bread).expect(404);

      expect((res.body as { message: string }).message).toBe(
        `Category with ID ${bread} is not in this group`,
      );
      expect(await members(food.id)).toEqual([bread]);
    });

    it('answers 404 for an ungrouped, unknown or deleted category', async () => {
      const group = await createGroup('Groceries');
      const loose = await postCategory('Loose X');
      const gone = await postCategory('Gone X');
      await putCategories(group.id, [gone]).expect(200);
      await deleteCategory(gone);
      for (const id of [loose, randomUUID(), gone]) {
        const res = await takeOut(group.id, id).expect(404);
        expect((res.body as { message: string }).message).toBe(
          `Category with ID ${id} is not in this group`,
        );
      }
    });

    it('answers 404 for an unknown or deleted group', async () => {
      const group = await createGroup('Groceries');
      const bread = await postCategory('Bread X');
      await deleteGroup(group.id).expect(204);
      for (const id of [group.id, randomUUID()]) {
        const res = await takeOut(id, bread).expect(404);
        expect((res.body as { message: string }).message).toBe(
          `Category group with ID ${id} not found`,
        );
      }
    });
  });
});
