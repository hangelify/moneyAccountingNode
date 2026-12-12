import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/core';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { CategoryGroupService } from './category-group.service';

jest.setTimeout(30_000);

// Deleting a group is soft, so the foreign key does not clear the bill lines
// put in it by hand; the service does (HAN-199).
describe('deleting a group and its bill lines (PostgreSQL)', () => {
  let orm: MikroORM;
  const userId = randomUUID();
  const householdId = randomUUID();
  const pets = randomUUID();
  const home = randomUUID();
  const bread = randomUUID();

  const sql = <T = unknown>(q: string, params: unknown[] = []): Promise<T> =>
    orm.em.getConnection().execute(q, params) as Promise<T>;

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'DelGroup', ?, 'x')`,
      [userId, `del-group-lines-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, currency, created_by) values (?, 'Delete group lines', 'EUR', ?)`,
      [householdId, userId],
    );
    await sql(
      `insert into category_groups (id, name, household_id) values (?, 'Pets', ?), (?, 'Home', ?)`,
      [pets, householdId, home, householdId],
    );
    await sql(
      `insert into categories (id, name, household_id, group_id) values (?, 'Bread', ?, ?)`,
      [bread, householdId, home],
    );
  });

  afterAll(async () => {
    // Lines go with their bills.
    await sql('delete from bills where household_id = ?', [householdId]);
    await sql('delete from categories where household_id = ?', [householdId]);
    await sql('delete from households where id = ?', [householdId]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  const makeBill = async (status: string, deleted = false): Promise<string> => {
    const id = randomUUID();
    await sql(
      `insert into bills (id, household_id, bill_date, amount, status, deleted_at)
       values (?, ?, '2026-11-10', 1, ?, ${deleted ? 'now()' : 'null'})`,
      [id, householdId, status],
    );
    return id;
  };

  const addLine = async (
    billId: string,
    categoryId: string | null,
    groupId: string,
  ): Promise<string> => {
    const id = randomUUID();
    await sql(
      `insert into bill_sub_categories (id, bill_id, raw_name, amount, category_id, group_id)
       values (?, ?, 'item', 1, ?, ?)`,
      [id, billId, categoryId, groupId],
    );
    return id;
  };

  const lineOf = async (id: string): Promise<unknown> =>
    (
      await sql<unknown[]>(
        'select category_id, group_id from bill_sub_categories where id = ?',
        [id],
      )
    )[0];

  it('clears the group of its lines only', async () => {
    const confirmed = await makeBill('confirmed');
    const inConfirmed = await addLine(confirmed, bread, pets);
    const inDraft = await addLine(await makeBill('draft'), null, pets);
    const inDeleted = await addLine(
      await makeBill('confirmed', true),
      bread,
      pets,
    );
    const inHome = await addLine(confirmed, bread, home);

    await new CategoryGroupService(orm.em.fork()).remove(pets, householdId);

    expect(await lineOf(inConfirmed)).toEqual({
      category_id: bread,
      group_id: null,
    });
    expect(await lineOf(inDraft)).toEqual({
      category_id: null,
      group_id: null,
    });
    expect(await lineOf(inDeleted)).toEqual({
      category_id: bread,
      group_id: null,
    });
    expect(await lineOf(inHome)).toEqual({
      category_id: bread,
      group_id: home,
    });
    expect(
      await sql('select group_id from categories where id = ?', [bread]),
    ).toEqual([{ group_id: home }]);
  });
});
