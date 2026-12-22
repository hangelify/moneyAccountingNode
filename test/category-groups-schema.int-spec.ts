import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../src/mikro-orm.config';
import { Migration20261210120002_AddCategoriesGroupIdIndex } from '../src/migrations/Migration20261210120002_AddCategoriesGroupIdIndex';
import { Migration20261211140002_AddBillLineGroupIdIndex } from '../src/migrations/Migration20261211140002_AddBillLineGroupIdIndex';

// category_groups, categories.group_id (HAN-190) and a bill line's own group
// (HAN-199): the database enforces the group name rules and the template key,
// and keeps categories and lines when their group goes. Each test runs in a transaction that is rolled back.
describe('category groups schema (PostgreSQL)', () => {
  let orm: MikroORM;
  let trx: Awaited<
    ReturnType<ReturnType<MikroORM['em']['getConnection']>['begin']>
  >;

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
  });

  afterAll(async () => {
    await orm.close();
  });

  const conn = (): ReturnType<MikroORM['em']['getConnection']> =>
    orm.em.getConnection();
  const sql = (query: string, params: unknown[] = []): Promise<unknown> =>
    conn().execute(query, params, 'all', trx);

  beforeEach(async () => {
    trx = await conn().begin();
  });

  afterEach(async () => {
    await conn().rollback(trx);
  });

  const failure = async (
    query: string,
    params: unknown[] = [],
  ): Promise<{ code?: string; message: string }> => {
    await sql('savepoint expect_failure');
    try {
      await sql(query, params);
    } catch (err) {
      await sql('rollback to savepoint expect_failure');
      return err as { code?: string; message: string };
    }
    throw new Error(`expected to fail: ${query}`);
  };

  const household = async (): Promise<string> => {
    const userId = randomUUID();
    const householdId = randomUUID();
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'G', ?, 'x')`,
      [userId, `groups-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'G', ?, 'EUR')`,
      [householdId, userId],
    );
    return householdId;
  };

  const insertGroup =
    'insert into category_groups (id, household_id, name, template_key) values (?, ?, ?, ?)';

  const group = async (
    householdId: string,
    name: string,
    templateKey: string | null = null,
  ): Promise<string> => {
    const id = randomUUID();
    await sql(insertGroup, [id, householdId, name, templateKey]);
    return id;
  };

  const softDelete = (groupId: string): Promise<unknown> =>
    sql('update category_groups set deleted_at = now() where id = ?', [
      groupId,
    ]);

  it('rejects a live name differing only in case', async () => {
    const hid = await household();
    await group(hid, 'Groceries');

    const err = await failure(insertGroup, [
      randomUUID(),
      hid,
      'groceries',
      null,
    ]);
    expect(err.code).toBe('23505');
    expect(err.message).toContain(
      'category_groups_household_id_name_lower_unique',
    );
  });

  it('allows the name again after soft delete and in another household', async () => {
    const hid = await household();
    const other = await household();
    await softDelete(await group(hid, 'Groceries'));

    await expect(group(hid, 'GROCERIES')).resolves.toBeDefined();
    await expect(group(other, 'Groceries')).resolves.toBeDefined();
  });

  it('keeps template_key unique per household, deleted rows included', async () => {
    const hid = await household();
    const other = await household();
    await softDelete(await group(hid, 'Groceries', 'groceries'));

    const err = await failure(insertGroup, [
      randomUUID(),
      hid,
      'Food',
      'groceries',
    ]);
    expect(err.code).toBe('23505');
    expect(err.message).toContain(
      'category_groups_household_id_template_key_unique',
    );
    await expect(group(other, 'Groceries', 'groceries')).resolves.toBeDefined();
    await group(hid, 'Mine 1');
    await expect(group(hid, 'Mine 2')).resolves.toBeDefined();
  });

  it('rejects names outside 1–40 characters', async () => {
    const hid = await household();
    for (const name of ['', 'x'.repeat(41)]) {
      const err = await failure(insertGroup, [randomUUID(), hid, name, null]);
      expect(err.code).toBe('23514');
      expect(err.message).toContain('category_groups_name_length_check');
    }
    await expect(group(hid, 'x'.repeat(40))).resolves.toBeDefined();
  });

  it('fills the defaults', async () => {
    const hid = await household();
    const id = await group(hid, 'Home');

    const [row] = (await sql(
      'select sort_order, template_key, created_at, updated_at, deleted_at from category_groups where id = ?',
      [id],
    )) as [
      {
        sort_order: string;
        template_key: string | null;
        created_at: Date | null;
        updated_at: Date | null;
        deleted_at: Date | null;
      },
    ];
    expect(row.sort_order).toBe('0');
    expect(row.template_key).toBeNull();
    expect(row.created_at).not.toBeNull();
    expect(row.updated_at).not.toBeNull();
    expect(row.deleted_at).toBeNull();
  });

  it('clears categories.group_id when the group is deleted', async () => {
    const hid = await household();
    const groupId = await group(hid, 'Groceries');
    const categoryId = randomUUID();
    await sql(
      `insert into categories (id, name, household_id, group_id) values (?, 'Bread', ?, ?)`,
      [categoryId, hid, groupId],
    );

    await sql('delete from category_groups where id = ?', [groupId]);

    const [row] = (await sql('select group_id from categories where id = ?', [
      categoryId,
    ])) as [{ group_id: string | null }];
    expect(row.group_id).toBeNull();
  });

  const insertLine = `insert into bill_sub_categories (id, bill_id, raw_name, amount, group_id)
     values (?, ?, 'item', 1, ?)`;

  const bill = async (householdId: string): Promise<string> => {
    const id = randomUUID();
    await sql(
      `insert into bills (id, household_id, bill_date, amount, status)
       values (?, ?, '2026-11-01', 1, 'confirmed')`,
      [id, householdId],
    );
    return id;
  };

  it("clears a bill line's group_id when the group is deleted", async () => {
    const hid = await household();
    const groupId = await group(hid, 'Pets');
    const lineId = randomUUID();
    await sql(insertLine, [lineId, await bill(hid), groupId]);

    await sql('delete from category_groups where id = ?', [groupId]);

    expect(
      await sql('select group_id from bill_sub_categories where id = ?', [
        lineId,
      ]),
    ).toEqual([{ group_id: null }]);
  });

  it("rejects a bill line's group that does not exist", async () => {
    const billId = await bill(await household());

    const err = await failure(insertLine, [randomUUID(), billId, randomUUID()]);

    expect(err.code).toBe('23503');
    expect(err.message).toContain('bill_sub_categories_group_id_fkey');
  });

  it('deletes the groups of a deleted household', async () => {
    const hid = await household();
    await group(hid, 'Groceries');

    await sql('delete from households where id = ?', [hid]);

    const [row] = (await sql(
      'select count(*)::int as n from category_groups where household_id = ?',
      [hid],
    )) as [{ n: number }];
    expect(row.n).toBe(0);
  });

  it.each(['categories_group_id_fkey', 'bill_sub_categories_group_id_fkey'])(
    'has a validated %s',
    async (name) => {
      const rows = (await sql(
        `select convalidated from pg_constraint where conname = ?`,
        [name],
      )) as { convalidated: boolean }[];
      expect(rows).toEqual([{ convalidated: true }]);
    },
  );
});

// The index migrations run outside any transaction (HAN-190, HAN-199).
describe('group_id index migrations (PostgreSQL)', () => {
  let orm: MikroORM;

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
  });

  afterAll(async () => {
    await orm.close();
  });

  // A concurrent build that failed midway leaves an INVALID index of the
  // same name; `if not exists` alone would keep it. The migration drops it
  // first, so a rerun ends with one valid index. Outside any transaction:
  // concurrent builds cannot run in one.
  it.each([
    [
      'categories_group_id_index',
      Migration20261210120002_AddCategoriesGroupIdIndex,
    ],
    [
      'bill_sub_categories_group_id_partial_index',
      Migration20261211140002_AddBillLineGroupIdIndex,
    ],
  ])('replaces an INVALID %s left by a failed run', async (name, Index) => {
    const conn = orm.em.getConnection();
    await conn.execute(
      `update pg_index set indisvalid = false where indexrelid = ?::regclass`,
      [name],
    );
    const migration = new Index(orm.em.getDriver(), orm.config);
    migration.up();
    for (const query of migration.getQueries()) {
      await conn.execute(query);
    }
    await orm.em.getConnection().execute('reset lock_timeout');
    await orm.em.getConnection().execute('reset statement_timeout');

    const rows = await orm.em
      .getConnection()
      .execute<
        { indisvalid: boolean }[]
      >(`select i.indisvalid from pg_index i join pg_class c on c.oid = i.indexrelid where c.relname = ?`, [name]);
    expect(rows).toEqual([{ indisvalid: true }]);
  });
});
