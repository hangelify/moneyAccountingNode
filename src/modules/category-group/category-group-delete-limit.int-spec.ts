import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { CategoryGroupService } from './category-group.service';

jest.setTimeout(30_000);

const NOW = new Date('2026-11-15T10:00:00Z');

type TargetColumn = 'category_id' | 'group_id';

// Deleting a group lets its open limit run to the end of its period, as
// deleting a category does (HAN-194).
describe('deleting a group and its limit (PostgreSQL)', () => {
  let orm: MikroORM;
  const userId = randomUUID();
  const householdId = randomUUID();

  const sql = <T = unknown>(q: string, params: unknown[] = []): Promise<T> =>
    orm.em.getConnection().execute(q, params) as Promise<T>;

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'DelGroup', ?, 'x')`,
      [userId, `del-group-limit-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, currency, created_by) values (?, 'Delete group limit', 'EUR', ?)`,
      [householdId, userId],
    );
  });

  afterAll(async () => {
    await sql('delete from categories where household_id = ?', [householdId]);
    // Groups, limits and marks go with the household.
    await sql('delete from households where id = ?', [householdId]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  const remove = (groupId: string, now = NOW): Promise<void> =>
    new CategoryGroupService(orm.em.fork()).remove(groupId, householdId, now);

  /** A group with one category in it. */
  async function makeGroup(): Promise<{ groupId: string; categoryId: string }> {
    const groupId = randomUUID();
    const categoryId = randomUUID();
    await sql(
      `insert into category_groups (id, name, household_id) values (?, ?, ?)`,
      [groupId, groupId, householdId],
    );
    await sql(
      `insert into categories (id, name, household_id, group_id) values (?, ?, ?, ?)`,
      [categoryId, categoryId, householdId, groupId],
    );
    return { groupId, categoryId };
  }

  /** A MONTHLY limit from 2026-11-01. */
  const addLimit = (
    column: TargetColumn,
    id: string,
    to: string | null,
  ): Promise<unknown> =>
    sql(
      `insert into category_limits
         (household_id, ${column}, period_type, amount, currency, effective_from, effective_to)
       values (?, ?, 'MONTHLY', 100, 'EUR', '2026-11-01', ?)`,
      [householdId, id, to],
    );

  const limitsOf = (column: TargetColumn, id: string): Promise<unknown[]> =>
    sql<unknown[]>(
      `select effective_from::text as effective_from,
              effective_to::text as effective_to
       from category_limits where ${column} = ? order by effective_from`,
      [id],
    );

  const marksOf = (column: TargetColumn, id: string): Promise<unknown[]> =>
    sql<unknown[]>(
      `select period_type, period_start::text as period_start, created_by_id
       from category_limit_carry_stops where ${column} = ?`,
      [id],
    );

  const isDeleted = async (groupId: string): Promise<boolean> => {
    const rows = await sql<{ deleted: boolean }[]>(
      `select deleted_at is not null as deleted from category_groups where id = ?`,
      [groupId],
    );
    return rows[0]?.deleted ?? false;
  };

  const CLOSED = [{ effective_from: '2026-11-01', effective_to: '2026-12-01' }];
  const NOVEMBER_MARK = [
    {
      period_type: 'MONTHLY',
      period_start: '2026-11-01',
      created_by_id: null,
    },
  ];

  it('closes an open limit at the next month start and marks the month', async () => {
    const { groupId, categoryId } = await makeGroup();
    await addLimit('group_id', groupId, null);

    await remove(groupId);

    expect(await limitsOf('group_id', groupId)).toEqual(CLOSED);
    expect(await marksOf('group_id', groupId)).toEqual(NOVEMBER_MARK);
    expect(await isDeleted(groupId)).toBe(true);
    expect(
      await sql('select group_id from categories where id = ?', [categoryId]),
    ).toEqual([{ group_id: null }]);
  });

  it('leaves an already closing limit as it is', async () => {
    const { groupId } = await makeGroup();
    await addLimit('group_id', groupId, '2026-12-01');

    await remove(groupId);

    expect(await limitsOf('group_id', groupId)).toEqual(CLOSED);
    expect(await marksOf('group_id', groupId)).toEqual([]);
  });

  it('deletes a group without a limit', async () => {
    const { groupId } = await makeGroup();

    await remove(groupId);

    expect(await limitsOf('group_id', groupId)).toEqual([]);
    expect(await marksOf('group_id', groupId)).toEqual([]);
    expect(await isDeleted(groupId)).toBe(true);
  });

  it('leaves the limit of a category of the group open', async () => {
    const { groupId, categoryId } = await makeGroup();
    await addLimit('group_id', groupId, null);
    await addLimit('category_id', categoryId, null);

    await remove(groupId);

    expect(await limitsOf('category_id', categoryId)).toEqual([
      { effective_from: '2026-11-01', effective_to: null },
    ]);
    expect(await marksOf('category_id', categoryId)).toEqual([]);
  });

  it('a second delete answers 404 and changes nothing', async () => {
    const { groupId } = await makeGroup();
    await addLimit('group_id', groupId, null);
    await remove(groupId);

    await expect(
      remove(groupId, new Date('2026-12-15T10:00:00Z')),
    ).rejects.toThrow(NotFoundException);

    expect(await limitsOf('group_id', groupId)).toEqual(CLOSED);
    expect(await marksOf('group_id', groupId)).toEqual(NOVEMBER_MARK);
  });
});
