import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../src/mikro-orm.config';
import { Migration20261211130000_SeedDefaultCategoryGroups } from '../src/migrations/Migration20261211130000_SeedDefaultCategoryGroups';
import {
  DEFAULT_CATEGORY_GROUPS,
  DEFAULT_CATEGORY_TREE,
} from '../src/modules/category';
import { defined } from '../src/common/testing/defined';

// Budgets made before HAN-166 have no default groups; the migration adds
// them. Each test runs in a transaction that is rolled back.
describe('SeedDefaultCategoryGroups migration (PostgreSQL)', () => {
  let orm: MikroORM;
  let trx: Awaited<
    ReturnType<ReturnType<MikroORM['em']['getConnection']>['begin']>
  >;

  interface GroupRow {
    id: string;
    key: string | null;
    name: string;
    sort_order: number;
    deleted: boolean;
    categories: string[];
  }

  interface CategoryRow {
    group_key: string | null;
    group_name: string | null;
    deleted: boolean;
    touched: boolean;
  }

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
  });

  afterAll(async () => {
    await orm.close();
  });

  const conn = (): ReturnType<MikroORM['em']['getConnection']> =>
    orm.em.getConnection();
  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T[]> => conn().execute<T[]>(query, params, 'all', trx);

  beforeEach(async () => {
    trx = await conn().begin();
  });

  afterEach(async () => {
    await conn().rollback(trx);
  });

  const runMigration = async (): Promise<void> => {
    const migration = new Migration20261211130000_SeedDefaultCategoryGroups(
      orm.em.getDriver(),
      orm.config,
    );
    migration.up();
    for (const query of migration.getQueries()) await sql(query as string);
  };

  const budget = async (deleted = false): Promise<string> => {
    const userId = randomUUID();
    const id = randomUUID();
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Groups', ?, 'x')`,
      [userId, `groups-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, created_by, currency, deleted_at)
       values (?, 'Groups', ?, 'EUR', ${deleted ? 'now()' : 'null'})`,
      [id, userId],
    );
    return id;
  };

  const group = async (
    householdId: string,
    name: string,
    sortOrder: number,
    { key, deleted = false }: { key?: string; deleted?: boolean } = {},
  ): Promise<string> => {
    const id = randomUUID();
    await sql(
      `insert into category_groups (id, household_id, name, sort_order, template_key, deleted_at)
       values (?, ?, ?, ?, ?, ${deleted ? 'now()' : 'null'})`,
      [id, householdId, name, sortOrder, key ?? null],
    );
    return id;
  };

  const category = async (
    householdId: string,
    name: string,
    {
      groupId = null,
      deleted = false,
    }: { groupId?: string | null; deleted?: boolean } = {},
  ): Promise<void> => {
    await sql(
      `insert into categories (household_id, name, group_id, updated_at, deleted_at)
       values (?, ?, ?, '2026-01-01', ${deleted ? 'now()' : 'null'})`,
      [householdId, name, groupId],
    );
  };

  /** All groups of the budget with the names of all their categories. */
  const groupsOf = async (householdId: string): Promise<GroupRow[]> => {
    const rows = await sql<GroupRow>(
      `select g.id, g.template_key as key, g.name, g.sort_order::int as sort_order,
              g.deleted_at is not null as deleted,
              coalesce(json_agg(c.name) filter (where c.id is not null), '[]') as categories
       from category_groups g
       left join categories c on c.group_id = g.id
       where g.household_id = ?
       group by g.id
       order by g.sort_order, g.name`,
      [householdId],
    );
    return rows.map((r) => ({ ...r, categories: [...r.categories].sort() }));
  };

  const groupOf = async (householdId: string, key: string): Promise<GroupRow> =>
    defined((await groupsOf(householdId)).find((g) => g.key === key));

  const categoryOf = async (
    householdId: string,
    name: string,
  ): Promise<CategoryRow> =>
    defined(
      (
        await sql<CategoryRow>(
          `select g.template_key as group_key, g.name as group_name,
                  c.deleted_at is not null as deleted,
                  c.updated_at > '2026-01-02' as touched
           from categories c left join category_groups g on g.id = c.group_id
           where c.household_id = ? and c.name = ?`,
          [householdId, name],
        )
      )[0],
    );

  const UNGROUPED = { group_key: null, group_name: null, touched: false };

  // The migration has its own copy of the table. Remove this test when the
  // default tree changes (HAN-53, HAN-54); never edit the migration.
  it('matches the default tree', async () => {
    const id = await budget();
    for (const c of DEFAULT_CATEGORY_TREE) await category(id, c.name);

    await runMigration();

    expect(await groupsOf(id)).toEqual(
      DEFAULT_CATEGORY_GROUPS.map((g, i) => ({
        id: expect.any(String) as string,
        key: g.key,
        name: g.name,
        sort_order: i,
        deleted: false,
        categories: DEFAULT_CATEGORY_TREE.filter((c) => c.group === g.key)
          .map((c) => c.name)
          .sort(),
      })),
    );
  });

  it('leaves renamed and own categories ungrouped', async () => {
    const id = await budget();
    await category(id, 'bread');
    await category(id, 'Cat');
    await category(id, 'Tea X');

    await runMigration();

    expect(await categoryOf(id, 'bread')).toMatchObject({
      group_key: 'groceries',
      touched: true,
    });
    expect(await categoryOf(id, 'Cat')).toMatchObject(UNGROUPED);
    expect(await categoryOf(id, 'Tea X')).toMatchObject(UNGROUPED);
    expect(await groupsOf(id)).toHaveLength(9);
    expect((await groupOf(id, 'pets')).categories).toEqual([]);
  });

  it('groups deleted categories too', async () => {
    const id = await budget();
    await category(id, 'Dairy', { deleted: true });

    await runMigration();

    expect(await categoryOf(id, 'Dairy')).toMatchObject({
      group_key: 'groceries',
      deleted: true,
    });
  });

  it('skips deleted budgets', async () => {
    const id = await budget(true);
    await category(id, 'Bread');

    await runMigration();

    expect(await groupsOf(id)).toEqual([]);
    expect(await categoryOf(id, 'Bread')).toMatchObject(UNGROUPED);
  });

  it("keeps the user's groups", async () => {
    const id = await budget();
    const mine = await group(id, 'Mine', 2);
    const home = await group(id, 'home', 3);
    await category(id, 'Bread', { groupId: mine });
    await category(id, 'Shopping Bags');

    await runMigration();

    const groups = await groupsOf(id);
    expect(groups.slice(0, 2)).toMatchObject([
      { id: mine, key: null, name: 'Mine', categories: ['Bread'] },
      { id: home, key: 'home', name: 'home', sort_order: 3, categories: [] },
    ]);
    expect(await categoryOf(id, 'Bread')).toMatchObject({ touched: false });
    expect(await categoryOf(id, 'Shopping Bags')).toMatchObject(UNGROUPED);
    expect(groups.slice(2).map((g) => [g.key, g.sort_order])).toEqual(
      DEFAULT_CATEGORY_GROUPS.map((g, i) => [g.key, 4 + i]).filter(
        ([key]) => key !== 'home',
      ),
    );
  });

  it('leaves deleted groups deleted', async () => {
    const id = await budget();
    await group(id, 'Pets', 0, { key: 'pets', deleted: true });
    await category(id, 'Cat Supplies');

    await runMigration();

    expect((await groupsOf(id)).filter((g) => g.key === 'pets')).toMatchObject([
      { deleted: true, categories: [] },
    ]);
    expect(await categoryOf(id, 'Cat Supplies')).toMatchObject(UNGROUPED);
  });

  it('changes nothing the second time', async () => {
    const id = await budget();
    await group(id, 'home', 3);
    for (const name of ['Bread', 'Shopping Bags', 'Tea X']) {
      await category(id, name);
    }
    await category(id, 'Dairy', { deleted: true });
    const state = async (): Promise<unknown[]> => [
      await sql(
        'select * from category_groups where household_id = ? order by id',
        [id],
      ),
      await sql('select * from categories where household_id = ? order by id', [
        id,
      ]),
    ];
    await runMigration();
    // now() is the same in the whole transaction: make a second write visible.
    for (const table of ['category_groups', 'categories']) {
      await sql(
        `update ${table} set updated_at = '2026-01-01' where household_id = ?`,
        [id],
      );
    }
    const before = await state();
    expect(before[0]).toHaveLength(9);

    await runMigration();

    expect(await state()).toEqual(before);
  });
});
