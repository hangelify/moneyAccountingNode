import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import type { Test } from 'supertest';
import {
  createTestApp,
  registerUser,
  removeDefaultGroups,
  resetThrottling,
  TestUser,
} from './utils/app';

// Whitelist and normalization of category, sub-category and group names (HAN-57).
describe('Category name validation (e2e)', () => {
  let app: NestExpressApplication;
  let user: TestUser;

  const http = (): ReturnType<typeof request> => request(app.getHttpServer());
  const auth = (): string => `Bearer ${user.accessToken}`;
  const base = (): string => `/households/${user.householdId}`;

  const post = (path: string, body: object): Test =>
    http().post(`${base()}${path}`).set('Authorization', auth()).send(body);
  const put = (path: string, body: object): Test =>
    http().put(`${base()}${path}`).set('Authorization', auth()).send(body);
  const get = (path: string): Test =>
    http().get(`${base()}${path}`).set('Authorization', auth());

  async function createCategory(name: string): Promise<string> {
    const res = await post('/categories', { name }).expect(201);
    return (res.body as { id: string }).id;
  }

  async function subCategoryNames(): Promise<string[]> {
    const res = await get('/sub-categories').expect(200);
    return (res.body as { name: string }[]).map((s) => s.name);
  }

  beforeAll(async () => {
    app = await createTestApp();
  });

  beforeEach(async () => {
    resetThrottling(app);
    user = await registerUser(app, 'names');
    await removeDefaultGroups(app, user.householdId);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('POST /categories', () => {
    it.each([
      ['a zero-width space', 'Еда\u200B'],
      ['41 characters', 'a'.repeat(41)],
      ['a plus sign', 'a+b'],
      ['a line break', 'a\nb'],
      ['only spaces', '   '],
    ])('answers 400 for %s', async (_label, name) => {
      const res = await post('/categories', { name }).expect(400);
      expect(JSON.stringify(res.body)).toContain('name');
    });

    it.each([['Tea & Coffee'], ['Кофе ☕'], ['Îngrijire ș ț']])(
      'accepts %p',
      async (name) => {
        const res = await post('/categories', { name }).expect(201);
        expect((res.body as { name: string }).name).toBe(name);
      },
    );

    it('stores the name normalized and sees it as a duplicate', async () => {
      const res = await post('/categories', { name: '  Milk  ' }).expect(201);
      expect((res.body as { name: string }).name).toBe('Milk');
      await post('/categories', { name: 'milk' }).expect(409);
    });
  });

  describe('PUT /categories/:id', () => {
    it('answers 400 for a name with a percent sign', async () => {
      const id = await createCategory('Food');
      await put(`/categories/${id}`, { name: 'a%' }).expect(400);
    });

    it('accepts a valid new name', async () => {
      const id = await createCategory('Food');
      const res = await put(`/categories/${id}`, { name: ' Drinks ' }).expect(
        200,
      );
      expect((res.body as { name: string }).name).toBe('Drinks');
    });
  });

  describe('bulk create categories', () => {
    it('answers 400 and creates nothing when one item is bad', async () => {
      await post('/categories/bulk', {
        categories: [{ name: 'Good' }, { name: 'bad+one' }],
      }).expect(400);
      const res = await get('/categories').expect(200);
      const names = (res.body as { name: string }[]).map((c) => c.name);
      expect(names).not.toContain('Good');
    });
  });

  describe('sub-categories', () => {
    it('answers 400 for a bad name on create', async () => {
      const category_id = await createCategory('Food');
      await post('/sub-categories', { category_id, name: 'a+b' }).expect(400);
    });

    it('answers 400 and creates none when one bulk item is bad', async () => {
      const category_id = await createCategory('Food');
      await post('/sub-categories/bulk', {
        category_id,
        sub_categories: [{ name: 'Good' }, { name: 'bad%' }],
      }).expect(400);
      expect(await subCategoryNames()).not.toContain('Good');
    });

    it('creates a bulk batch of valid names, normalized', async () => {
      const category_id = await createCategory('Food');
      await post('/sub-categories/bulk', {
        category_id,
        sub_categories: [{ name: ' Meat & Fish ' }, { name: 'Кофе ☕' }],
      }).expect(201);
      expect(await subCategoryNames()).toEqual(
        expect.arrayContaining(['Meat & Fish', 'Кофе ☕']),
      );
    });

    it('answers 400 for a bad name on update', async () => {
      const category_id = await createCategory('Food');
      const res = await post('/sub-categories', {
        category_id,
        name: 'Fruit',
      }).expect(201);
      const id = (res.body as { id: string }).id;
      await put(`/sub-categories/${id}`, { name: 'a%' }).expect(400);
    });
  });

  describe('category groups', () => {
    it('answers 400 for a bad group name', async () => {
      await post('/category-groups', { name: 'a+b' }).expect(400);
    });
  });
});
