import { MikroORM, EntityManager } from '@mikro-orm/core';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { Test } from '@nestjs/testing';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Category } from '../../entities/category.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { User } from '../../entities/user.entity';
import { Household } from '../../entities/household.entity';
import { Currency } from '../../types/currency.enum';
import { CategoryDefaultsService } from './category-defaults.service';
import { defined } from '../../common/testing/defined';
import { DEFAULT_CATEGORY_GROUPS, DEFAULT_CATEGORY_TREE } from './defaults';

jest.setTimeout(30_000);

const NAME_PREFIX = 'seed-spec-household-';

describe('CategoryDefaultsService', () => {
  let orm: MikroORM;
  let em: EntityManager;
  let service: CategoryDefaultsService;

  /** Create a throw-away User + Household for test isolation. */
  async function makeHousehold(label: string): Promise<Household> {
    const fork = em.fork();
    const u = fork.create(User, {
      email: `${NAME_PREFIX}${label}-${Date.now()}-${Math.random()}@test`,
      first_name: 'Seed',
      password: 'supersecret-password-for-test',
      currency: Currency.EUR,
      created_at: new Date(),
      updated_at: new Date(),
    });
    const h = fork.create(Household, {
      name: `${NAME_PREFIX}${label}`,
      currency: Currency.EUR,
      created_by: u,
      created_at: new Date(),
    });
    await fork.persist(u).persist(h).flush();
    return h;
  }

  async function cleanupOwned(): Promise<void> {
    if (!em) return;
    const fork = em.fork();
    // FK order: sub_categories → categories → households → users
    await fork.nativeDelete(SubCategory, {
      category: { household: { name: { $like: `${NAME_PREFIX}%` } } },
    });
    await fork.nativeDelete(Category, {
      household: { name: { $like: `${NAME_PREFIX}%` } },
    });
    await fork.nativeDelete(Household, { name: { $like: `${NAME_PREFIX}%` } });
    await fork.nativeDelete(User, {
      email: { $like: `${NAME_PREFIX}%` },
    });
  }

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [
        MikroOrmModule.forRoot({
          driver: PostgreSqlDriver,
          host: process.env['DB_HOST'] || 'localhost',
          port: parseInt(process.env['DB_PORT'] || '5432', 10),
          user: process.env['DB_USER'] || 'postgres',
          password: process.env['DB_PASSWORD'] || 'postgres',
          dbName: process.env['DB_NAME'] || 'accounting',
          entities: ['./dist/**/*.entity.js'],
          entitiesTs: ['./src/**/*.entity.ts'],
          allowGlobalContext: true,
        }),
        MikroOrmModule.forFeature([Category, SubCategory]),
      ],
      providers: [CategoryDefaultsService],
    }).compile();
    orm = mod.get(MikroORM);
    em = orm.em;
    service = mod.get(CategoryDefaultsService);
  });

  beforeEach(cleanupOwned);
  afterAll(async () => {
    await cleanupOwned();
    if (orm) await orm.close(true);
  });

  it('creates 12 categories and ~70 subcategories for a fresh household', async () => {
    const household = await makeHousehold('fresh');
    const { categoriesCreated, subCategoriesCreated } =
      await service.seedForHousehold(household.id);
    const expectedCats = DEFAULT_CATEGORY_TREE.length;
    const expectedSubs = DEFAULT_CATEGORY_TREE.reduce(
      (n, c) => n + c.subCategories.length,
      0,
    );
    expect(categoriesCreated).toBe(expectedCats);
    expect(subCategoriesCreated).toBe(expectedSubs);
  });

  it('is idempotent — running twice creates 0 new rows the second time', async () => {
    const household = await makeHousehold('idempotent');
    await service.seedForHousehold(household.id);
    const second = await service.seedForHousehold(household.id);
    expect(second.categoriesCreated).toBe(0);
    expect(second.subCategoriesCreated).toBe(0);
  });

  it('restores a deleted category with its full default subcategory set', async () => {
    const household = await makeHousehold('del-cat');
    await service.seedForHousehold(household.id);
    const fork = em.fork();
    const bread = await fork.findOneOrFail(
      Category,
      { household: { id: household.id }, name: 'Bread', deleted_at: null },
      { populate: ['subCategories'] },
    );
    bread.deleted_at = new Date();
    for (const sub of bread.subCategories) {
      sub.deleted_at = new Date();
    }
    await fork.flush();

    const res = await service.seedForHousehold(household.id);
    const breadDefaults = DEFAULT_CATEGORY_TREE.find(
      (c) => c.name === 'Bread',
    )!;
    expect(res.categoriesCreated).toBe(1);
    expect(res.subCategoriesCreated).toBe(breadDefaults.subCategories.length);
  });

  it('re-adds a deleted subcategory without touching its siblings', async () => {
    const household = await makeHousehold('del-sub');
    await service.seedForHousehold(household.id);
    const fork = em.fork();
    const bread = await fork.findOneOrFail(
      Category,
      { household: { id: household.id }, name: 'Bread', deleted_at: null },
      { populate: ['subCategories'] },
    );
    const pita = bread.subCategories.getItems().find((s) => s.name === 'pita')!;
    pita.deleted_at = new Date();
    await fork.flush();

    const res = await service.seedForHousehold(household.id);
    expect(res.categoriesCreated).toBe(0);
    expect(res.subCategoriesCreated).toBe(1);
  });

  it('preserves household-added subcategories and adds only missing defaults', async () => {
    const household = await makeHousehold('custom');
    const fork = em.fork();
    const bread = fork.create(Category, {
      name: 'Bread',
      household: fork.getReference(Household, household.id),
      created_at: new Date(),
      updated_at: new Date(),
    });
    await fork.persist(bread).flush();
    for (const name of ['pita', 'tortilla']) {
      const sc = fork.create(SubCategory, {
        name,
        category: fork.getReference(Category, bread.id),
        created_at: new Date(),
        updated_at: new Date(),
      });
      fork.persist(sc);
    }
    await fork.flush();

    const res = await service.seedForHousehold(household.id);
    const breadDefaults = DEFAULT_CATEGORY_TREE.find(
      (c) => c.name === 'Bread',
    )!;
    expect(res.categoriesCreated).toBe(DEFAULT_CATEGORY_TREE.length - 1);
    const missingInBread = breadDefaults.subCategories.length - 1; // pita already there
    const allOtherSubs = DEFAULT_CATEGORY_TREE.filter(
      (c) => c.name !== 'Bread',
    ).reduce((n, c) => n + c.subCategories.length, 0);
    expect(res.subCategoriesCreated).toBe(missingInBread + allOtherSubs);

    const fork2 = em.fork();
    const tortilla = await fork2.findOne(SubCategory, { name: 'tortilla' });
    expect(tortilla).not.toBeNull();
  });

  // Default groups of categories (HAN-166).
  describe('groups', () => {
    interface GroupRow {
      id: string;
      key: string | null;
      name: string;
      sort_order: number;
      deleted: boolean;
      categories: string[];
    }

    const sql = <T = unknown>(
      query: string,
      params: unknown[] = [],
    ): Promise<T[]> =>
      em.getConnection().execute(query, params) as Promise<T[]>;

    /** All groups of the household with the names of their live categories. */
    const groupsOf = async (householdId: string): Promise<GroupRow[]> => {
      const rows = await sql<GroupRow>(
        `select g.id, g.template_key as key, g.name, g.sort_order::int as sort_order,
                g.deleted_at is not null as deleted,
                coalesce(json_agg(c.name) filter (where c.id is not null), '[]') as categories
         from category_groups g
         left join categories c on c.group_id = g.id and c.deleted_at is null
         where g.household_id = ?
         group by g.id
         order by g.sort_order, g.name`,
        [householdId],
      );
      return rows.map((r) => ({ ...r, categories: [...r.categories].sort() }));
    };

    const groupOf = async (
      householdId: string,
      key: string,
    ): Promise<GroupRow> =>
      defined((await groupsOf(householdId)).find((g) => g.key === key));

    const ungrouped = async (householdId: string): Promise<string[]> =>
      (
        await sql<{ name: string }>(
          `select name from categories
           where household_id = ? and group_id is null and deleted_at is null`,
          [householdId],
        )
      )
        .map((r) => r.name)
        .sort();

    const expected = DEFAULT_CATEGORY_GROUPS.map((g, i) => ({
      id: expect.any(String) as string,
      key: g.key,
      name: g.name,
      sort_order: i,
      deleted: false,
      categories: DEFAULT_CATEGORY_TREE.filter((c) => c.group === g.key)
        .map((c) => c.name)
        .sort(),
    }));

    const addGroup = async (
      householdId: string,
      name: string,
      sortOrder: number,
    ): Promise<string> =>
      defined(
        (
          await sql<{ id: string }>(
            `insert into category_groups (household_id, name, sort_order)
             values (?, ?, ?) returning id`,
            [householdId, name, sortOrder],
          )
        )[0],
      ).id;

    const addCategory = async (
      householdId: string,
      name: string,
      groupId: string | null = null,
    ): Promise<string> =>
      defined(
        (
          await sql<{ id: string }>(
            `insert into categories (household_id, name, group_id)
             values (?, ?, ?) returning id`,
            [householdId, name, groupId],
          )
        )[0],
      ).id;

    const addLimit = (
      householdId: string,
      column: 'category_id' | 'group_id',
      targetId: string,
    ): Promise<unknown> =>
      sql(
        `insert into category_limits
           (household_id, ${column}, period_type, amount, currency, effective_from)
         values (?, ?, 'MONTHLY', 100, 'EUR', '2026-01-01')`,
        [householdId, targetId],
      );

    const limits = (householdId: string): Promise<unknown[]> =>
      sql('select * from category_limits where household_id = ? order by id', [
        householdId,
      ]);

    const deleteCategory = (
      householdId: string,
      name: string,
    ): Promise<unknown> =>
      sql(
        `update categories set deleted_at = now()
         where household_id = ? and name = ? and deleted_at is null`,
        [householdId, name],
      );

    const moveCategory = (
      householdId: string,
      name: string,
      groupId: string | null,
    ): Promise<unknown> =>
      sql(
        'update categories set group_id = ? where household_id = ? and name = ?',
        [groupId, householdId, name],
      );

    const deleteGroup = (id: string): Promise<unknown> =>
      sql('update category_groups set deleted_at = now() where id = ?', [id]);

    it('puts every default category in its group', async () => {
      const { id } = await makeHousehold('groups-fresh');
      const { groupsCreated } = await service.seedForHousehold(id);

      expect(groupsCreated).toBe(9);
      const groups = await groupsOf(id);
      expect(groups).toEqual(expected);
      expect(groups.map((g) => g.key)).toEqual([
        'groceries',
        'eating_out',
        'household_chemicals',
        'home',
        'health',
        'pets',
        'clothing_leisure',
        'electronics',
        'other',
      ]);
      expect(groups[2]?.categories).toEqual([
        'Cosmetics & Skin Care',
        'Household & Domestic Goods',
        'Household Chemicals',
        'Personal Hygiene',
      ]);
      expect(await ungrouped(id)).toEqual([]);
    });

    it('changes nothing the second time', async () => {
      const { id } = await makeHousehold('groups-twice');
      await service.seedForHousehold(id);
      const state = async (): Promise<unknown[]> => [
        await sql(
          'select * from category_groups where household_id = ? order by id',
          [id],
        ),
        await sql(
          'select * from categories where household_id = ? order by id',
          [id],
        ),
      ];
      const before = await state();

      const second = await service.seedForHousehold(id);

      expect(second.groupsCreated).toBe(0);
      expect(await state()).toEqual(before);
    });

    it('keeps what the user changed', async () => {
      const { id } = await makeHousehold('groups-changed');
      await service.seedForHousehold(id);
      await moveCategory(id, 'Cat Supplies', null);
      await deleteGroup((await groupOf(id, 'pets')).id);
      await moveCategory(id, 'Dairy', null);
      await moveCategory(id, 'Bread', (await groupOf(id, 'home')).id);

      await service.seedForHousehold(id);

      const pets = (await groupsOf(id)).filter((g) => g.name === 'Pets');
      expect(pets).toMatchObject([{ key: 'pets', deleted: true }]);
      expect(await ungrouped(id)).toEqual(['Cat Supplies', 'Dairy']);
      expect((await groupOf(id, 'home')).categories).toContain('Bread');
    });

    it('puts a restored category in its live group', async () => {
      const { id } = await makeHousehold('groups-restored');
      await service.seedForHousehold(id);
      await deleteCategory(id, 'Bread');
      await deleteCategory(id, 'Cat Supplies');
      await deleteGroup((await groupOf(id, 'pets')).id);

      await service.seedForHousehold(id);

      expect((await groupOf(id, 'groceries')).categories).toContain('Bread');
      expect(await ungrouped(id)).toEqual(['Cat Supplies']);
    });

    it('follows the key of a renamed group', async () => {
      const { id } = await makeHousehold('groups-renamed');
      await service.seedForHousehold(id);
      const groceries = await groupOf(id, 'groceries');
      await sql("update category_groups set name = 'Food' where id = ?", [
        groceries.id,
      ]);
      await deleteCategory(id, 'Bread');

      const { groupsCreated } = await service.seedForHousehold(id);

      expect(groupsCreated).toBe(0);
      expect(await groupOf(id, 'groceries')).toEqual({
        ...groceries,
        name: 'Food',
      });
      expect((await groupsOf(id)).map((g) => g.name)).not.toContain(
        'Groceries',
      );
    });

    it('adopts a group with a default name', async () => {
      const { id } = await makeHousehold('groups-adopted');
      const own = await addGroup(id, 'GROCERIES', 4);
      await addCategory(id, 'Tea X', own);
      await addLimit(id, 'group_id', own);
      await addLimit(id, 'category_id', await addCategory(id, 'Bread'));
      const limitsBefore = await limits(id);

      const { groupsCreated } = await service.seedForHousehold(id);

      expect(groupsCreated).toBe(8);
      const groceries = await groupOf(id, 'groceries');
      expect(groceries).toMatchObject({
        id: own,
        name: 'GROCERIES',
        sort_order: 4,
      });
      expect(groceries.categories).toEqual(
        expect.arrayContaining(['Dairy', 'Tea X']),
      );
      expect(await ungrouped(id)).toEqual(['Bread']);
      expect(
        (await groupsOf(id))
          .filter((g) => g.id !== own)
          .map((g) => [g.key, g.sort_order]),
      ).toEqual(expected.slice(1).map((g) => [g.key, 5 + g.sort_order]));
      expect(await limits(id)).toEqual(limitsBefore);
    });

    it('skips a group whose name another default group has', async () => {
      const { id } = await makeHousehold('groups-name-taken');
      await service.seedForHousehold(id);
      const groceries = await groupOf(id, 'groceries');
      const home = await groupOf(id, 'home');
      await sql('delete from category_groups where id = ?', [groceries.id]);
      await sql("update category_groups set name = 'Groceries' where id = ?", [
        home.id,
      ]);

      const { groupsCreated } = await service.seedForHousehold(id);

      expect(groupsCreated).toBe(0);
      expect((await groupsOf(id)).map((g) => g.key)).not.toContain('groceries');
      expect(await groupOf(id, 'home')).toEqual({ ...home, name: 'Groceries' });
      expect(await ungrouped(id)).toEqual(groceries.categories);
    });

    it('groups the categories of a budget without groups', async () => {
      const { id } = await makeHousehold('groups-none');
      await addLimit(id, 'category_id', await addCategory(id, 'bread'));
      await addCategory(id, 'Tea X');
      const limitsBefore = await limits(id);

      await service.seedForHousehold(id);

      expect((await groupOf(id, 'groceries')).categories).toContain('bread');
      expect(await ungrouped(id)).toEqual(['Tea X']);
      expect(await limits(id)).toEqual(limitsBefore);
    });

    it('two seeds at once make one set of groups', async () => {
      const { id } = await makeHousehold('groups-race');
      for (const c of DEFAULT_CATEGORY_TREE) await addCategory(id, c.name);

      const both = await Promise.all([
        service.seedForHousehold(id),
        service.seedForHousehold(id),
      ]);

      expect(both.map((r) => r.groupsCreated).sort()).toEqual([0, 9]);
      expect(await groupsOf(id)).toEqual(expected);
    });
  });
});
