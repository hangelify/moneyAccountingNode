import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import { CategoryLimitDto, CategoryLimitService } from '.';

jest.setTimeout(30_000);

const at = (day: string): Date => new Date(`${day}T10:00:00Z`);
const NOW = at('2026-11-15');
const OCTOBER = at('2026-10-10');
const { MONTHLY } = LimitPeriodType;

// Limits of category groups through the service (HAN-195): the answers and
// the common list. The write rules themselves are in group-limit.int-spec.ts.
describe('limits of groups in the service (PostgreSQL)', () => {
  let orm: MikroORM;
  let service: CategoryLimitService;
  let householdId: string;
  const userId = randomUUID();

  const sql = (query: string, params: unknown[]): Promise<unknown> =>
    orm.em.getConnection().execute(query, params);

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    service = new CategoryLimitService(orm.em);
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Limits', ?, 'x')`,
      [userId, `limits-of-groups-${userId}@example.com`],
    );
  });

  beforeEach(async () => {
    householdId = randomUUID();
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'Limits', ?, 'EUR')`,
      [householdId, userId],
    );
  });

  afterEach(async () => {
    await sql('delete from categories where household_id = ?', [householdId]);
    // Groups and limits go with the household.
    await sql('delete from households where id = ?', [householdId]);
  });

  afterAll(async () => {
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  async function group(name: string, sortOrder = 0): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into category_groups (id, name, household_id, sort_order) values (?, ?, ?, ?)`,
      [id, name, householdId, sortOrder],
    );
    return id;
  }

  async function category(
    name: string,
    groupId: string | null = null,
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into categories (id, name, household_id, group_id) values (?, ?, ?, ?)`,
      [id, name, householdId, groupId],
    );
    return id;
  }

  const monthly = (
    amount: number,
  ): { period_type: LimitPeriodType; amount: number } => ({
    period_type: MONTHLY,
    amount,
  });

  const limitGroup = (
    groupId: string,
    amount: number,
    now = NOW,
  ): Promise<CategoryLimitDto> =>
    service.createForGroup(
      { householdId, groupId },
      userId,
      monthly(amount),
      now,
    );

  const limitCategory = (category_id: string): Promise<CategoryLimitDto> =>
    service.create(householdId, userId, { category_id, ...monthly(50) }, NOW);

  const list = (history: boolean): Promise<CategoryLimitDto[]> =>
    service.list(householdId, history, NOW);

  it('creates, replaces and removes a limit of a group', async () => {
    const groupId = await group('Groceries');
    const scope = { householdId, groupId };

    const { id, ...created } = await limitGroup(groupId, 400, OCTOBER);
    expect(id).toEqual(expect.any(String));
    expect(created).toEqual({
      target: { type: 'group', id: groupId, name: 'Groceries' },
      category_id: null,
      category_name: null,
      category_archived: null,
      period_type: MONTHLY,
      amount: 400,
      currency: 'EUR',
      effective_from: '2026-10-01',
      effective_to: null,
    });

    const updated = await service.updateForGroup(
      scope,
      userId,
      monthly(450),
      NOW,
    );
    expect(updated).toMatchObject({
      target: created.target,
      amount: 450,
      effective_from: '2026-11-01',
      effective_to: null,
    });

    const removed = await service.removeForGroup(scope, userId, NOW);
    // A removed limit has a new id (HAN-247).
    expect(removed.id).not.toBe(updated.id);
    expect(removed).toEqual(
      Object.assign(updated, { id: removed.id, effective_to: '2026-12-01' }),
    );

    expect(await list(false)).toEqual([removed]);
    expect(await list(true)).toEqual([
      { id, ...created, effective_to: '2026-11-01' },
      removed,
    ]);
  });

  it('refuses a second limit, and a change without one', async () => {
    const limited = await group('Limited');
    await limitGroup(limited, 400);
    await expect(limitGroup(limited, 500)).rejects.toBeInstanceOf(
      ConflictException,
    );

    const scope = { householdId, groupId: await group('Free') };
    await expect(
      service.updateForGroup(scope, userId, monthly(1), NOW),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      service.removeForGroup(scope, userId, NOW),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect((await list(true)).map((l) => l.amount)).toEqual([400]);
  });

  it('lists groups first', async () => {
    const zoo = await group('Zoo', 1);
    const bar = await group('Bar', 2);
    const alpha = await group('Alpha', 2);
    // Written in an order that is neither the expected one nor its reverse.
    const bbb = await category('Bbb');
    await limitCategory(bbb);
    await limitGroup(bar, 10);
    const aaa = await category('Aaa');
    await limitCategory(aaa);
    await limitGroup(zoo, 20, OCTOBER);
    await service.updateForGroup(
      { householdId, groupId: zoo },
      userId,
      monthly(30),
      NOW,
    );
    await limitGroup(alpha, 40);

    expect(
      (await list(false)).map((l) => [l.target.type, l.target.name]),
    ).toEqual([
      ['group', 'Zoo'],
      ['group', 'Alpha'],
      ['group', 'Bar'],
      ['category', 'Aaa'],
      ['category', 'Bbb'],
    ]);

    const history = await list(true);
    expect(
      history.slice(0, 4).map((l) => [l.target.name, l.effective_from]),
    ).toEqual([
      ['Zoo', '2026-10-01'],
      ['Zoo', '2026-11-01'],
      ['Alpha', '2026-11-01'],
      ['Bar', '2026-11-01'],
    ]);
    // Categories keep their order by id in the history.
    expect(history.slice(4).map((l) => l.target.id)).toEqual([aaa, bbb].sort());
  });

  it('hides limits of a deleted group', async () => {
    const groupId = await group('Gone');
    const inside = await category('Inside');
    await limitGroup(groupId, 400);
    const kept = await limitCategory(inside);
    // Such a pair is only possible past the service (HAN-169).
    await sql('update categories set group_id = ? where id = ?', [
      groupId,
      inside,
    ]);
    expect(await list(false)).toHaveLength(2);

    await sql('update category_groups set deleted_at = ? where id = ?', [
      NOW,
      groupId,
    ]);

    expect(await list(false)).toEqual([kept]);
    expect(await list(true)).toEqual([kept]);
  });

  it('shows the current name', async () => {
    const groupId = await group('Old name');
    await limitGroup(groupId, 400);
    await sql('update category_groups set name = ? where id = ?', [
      'New name',
      groupId,
    ]);

    for (const history of [false, true]) {
      expect((await list(history)).map((l) => l.target.name)).toEqual([
        'New name',
      ]);
    }
  });
});
