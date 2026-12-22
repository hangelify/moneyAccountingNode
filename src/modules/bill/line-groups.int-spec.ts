import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { MikroORM, type EntityManager } from '@mikro-orm/core';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { lockLineGroups } from './line-groups';

jest.setTimeout(30_000);

// A bill write takes the manual groups of its lines FOR SHARE (HAN-201), so a
// group delete, which takes the group FOR UPDATE and then clears its lines,
// cannot leave a line pointing at the deleted group.
describe('manual groups of bill lines under a concurrent group delete (PostgreSQL)', () => {
  let orm: MikroORM;
  const userId = randomUUID();
  const householdId = randomUUID();
  const billId = randomUUID();

  const sql = <T = unknown>(q: string, params: unknown[] = []): Promise<T> =>
    orm.em.getConnection().execute(q, params) as Promise<T>;

  /** In `em`'s transaction. */
  const txSql = (
    em: EntityManager,
    q: string,
    params: unknown[] = [],
  ): Promise<unknown> =>
    em.getConnection().execute(q, params, 'run', em.getTransactionContext());

  /** The same steps as CategoryGroupService.remove, minus the limits. */
  const deleteGroup = (groupId: string): Promise<void> =>
    orm.em.fork().transactional(async (em) => {
      await txSql(
        em,
        'select id from category_groups where id = ? for update',
        [groupId],
      );
      await txSql(
        em,
        'update bill_sub_categories set group_id = null where group_id = ?',
        [groupId],
      );
      await txSql(
        em,
        'update category_groups set deleted_at = now() where id = ?',
        [groupId],
      );
    });

  const newGroup = async (): Promise<string> => {
    const id = randomUUID();
    await sql(
      `insert into category_groups (id, name, household_id) values (?, ?, ?)`,
      [id, `G ${id.slice(0, 8)}`, householdId],
    );
    return id;
  };

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'LineGroups', ?, 'x')`,
      [userId, `line-groups-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, currency, created_by) values (?, 'Line groups', 'EUR', ?)`,
      [householdId, userId],
    );
    await sql(
      `insert into bills (id, household_id, bill_date, amount, status)
       values (?, ?, '2026-11-10', 1, 'confirmed')`,
      [billId, householdId],
    );
  });

  afterAll(async () => {
    await sql('delete from bills where household_id = ?', [householdId]);
    await sql('delete from category_groups where household_id = ?', [
      householdId,
    ]);
    await sql('delete from households where id = ?', [householdId]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  it('a group delete between the check and the line write waits, then clears the line', async () => {
    const groupId = await newGroup();
    const lineId = randomUUID();
    let checked!: () => void;
    const groupChecked = new Promise<void>((resolve) => (checked = resolve));
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => (resume = resolve));

    // The write checks the group, then a delete comes in before the write
    // saves its line: the window the lock closes.
    const write = orm.em.fork().transactional(async (em) => {
      await lockLineGroups(em, householdId, [{ group_id: groupId }]);
      checked();
      await resumed;
      await txSql(
        em,
        `insert into bill_sub_categories (id, bill_id, raw_name, amount, group_id)
         values (?, ?, 'item', 1, ?)`,
        [lineId, billId, groupId],
      );
    });
    await groupChecked;

    let deleted = false;
    const remove = deleteGroup(groupId).then(() => {
      deleted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const deletedWhileWriting = deleted;

    resume();
    await write;
    await remove;
    expect(deletedWhileWriting).toBe(false);

    const [line] = await sql<{ group_id: string | null }[]>(
      'select group_id from bill_sub_categories where id = ?',
      [lineId],
    );
    expect(line?.group_id).toBeNull();
  });

  it('a bill write after the delete gets 400', async () => {
    const groupId = await newGroup();
    await deleteGroup(groupId);

    await expect(
      orm.em
        .fork()
        .transactional((em) =>
          lockLineGroups(em, householdId, [{ group_id: groupId }]),
        ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('a group of another household gets 400', async () => {
    const groupId = await newGroup();
    await expect(
      orm.em
        .fork()
        .transactional((em) =>
          lockLineGroups(em, randomUUID(), [{ group_id: groupId }]),
        ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('repeated and missing group ids need one lookup of the named groups', async () => {
    const groupId = await newGroup();
    const groups = await orm.em
      .fork()
      .transactional((em) =>
        lockLineGroups(em, householdId, [
          { group_id: groupId },
          { group_id: groupId },
          { group_id: null },
          {},
        ]),
      );
    expect([...groups.keys()]).toEqual([groupId]);
  });
});
