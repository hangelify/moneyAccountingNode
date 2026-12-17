import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import { CategoryLimitDto, CategoryLimitService } from '../category-limit';
import { CategoryGroupService } from './category-group.service';

jest.setTimeout(30_000);

const NOW = new Date('2026-11-15T10:00:00Z');
const { MONTHLY, YEARLY } = LimitPeriodType;

interface LimitConflict {
  reason: string;
  conflicts: CategoryLimitDto[];
}

type Versions = (string | null)[][];

// A category with a limit does not join a group with a limit (HAN-169).
describe('moving categories and limits (PostgreSQL)', () => {
  let orm: MikroORM;
  let limits: CategoryLimitService;
  let householdId: string;
  let groupId: string;
  let bread: string;
  const userId = randomUUID();

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T> => orm.em.getConnection().execute(query, params) as Promise<T>;

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    limits = new CategoryLimitService(orm.em);
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Move', ?, 'x')`,
      [userId, `move-limit-${userId}@example.com`],
    );
  });

  beforeEach(async () => {
    householdId = randomUUID();
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'Move', ?, 'EUR')`,
      [householdId, userId],
    );
    groupId = await group();
    bread = await category('Bread');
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

  async function group(): Promise<string> {
    const id = randomUUID();
    await sql(
      'insert into category_groups (id, name, household_id) values (?, ?, ?)',
      [id, id, householdId],
    );
    return id;
  }

  async function category(
    name: string,
    inGroup: string | null = null,
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      'insert into categories (id, name, household_id, group_id) values (?, ?, ?, ?)',
      [id, name, householdId, inGroup],
    );
    return id;
  }

  /** A limit of 100 written past the service; returns its id. */
  async function limit(
    column: 'category_id' | 'group_id',
    target: string,
    [from, to]: [string, string | null],
    period = MONTHLY,
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into category_limits
         (id, household_id, ${column}, period_type, amount, currency, effective_from, effective_to)
       values (?, ?, ?, ?, 100, 'EUR', ?, ?)`,
      [id, householdId, target, period, from, to],
    );
    return id;
  }

  /** Versions of a category or a group: `[from, to]`, oldest first. */
  async function versions(target: string): Promise<Versions> {
    const rows = await sql<{ f: string; t: string | null }[]>(
      `select effective_from::text as f, effective_to::text as t
       from category_limits where category_id = ? or group_id = ?
       order by effective_from`,
      [target, target],
    );
    return rows.map((r) => [r.f, r.t]);
  }

  async function groupOf(id: string): Promise<string | null> {
    const rows = await sql<{ group_id: string | null }[]>(
      'select group_id from categories where id = ?',
      [id],
    );
    return rows[0]?.group_id ?? null;
  }

  /** Every limit and every category's group, as stored. */
  const stored = async (): Promise<unknown> => [
    await sql(
      'select * from category_limits where household_id = ? order by id',
      [householdId],
    ),
    await sql(
      'select id, group_id from categories where household_id = ? order by id',
      [householdId],
    ),
  ];

  const move = (ids: string[], replaceLimitIds?: string[]): Promise<unknown> =>
    new CategoryGroupService(orm.em.fork()).assignCategories(
      groupId,
      householdId,
      ids,
      { now: NOW, replaceLimitIds },
    );

  /** The 409 body of a refused move, which must have changed nothing. */
  async function refused(
    ids: string[],
    replaceLimitIds?: string[],
  ): Promise<LimitConflict> {
    const before = await stored();
    const error: unknown = await move(ids, replaceLimitIds).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConflictException);
    expect(await stored()).toEqual(before);
    return (error as ConflictException).getResponse() as LimitConflict;
  }

  it('a limited category into a limited group', async () => {
    await category('In another group', await group());
    const id = await limit('category_id', bread, ['2026-10-01', null]);
    await limit('group_id', groupId, ['2026-10-01', null]);
    const [, ofBread] = await limits.list(householdId, false, NOW);

    expect(await refused([bread])).toEqual({
      statusCode: 409,
      message: 'Categories with a limit cannot join a group with a limit',
      reason: 'move_conflicts_with_group_limit',
      conflicts: [ofBread],
    });
    expect(ofBread?.id).toBe(id);
  });

  it('moves nothing when one category conflicts', async () => {
    const free = await category('Free');
    const id = await limit('category_id', bread, ['2026-10-01', null]);
    await limit('group_id', groupId, ['2026-10-01', null]);

    const conflict = await refused([free, bread]);

    expect(conflict.conflicts.map((l) => l.id)).toEqual([id]);
  });

  it('a removed limit still in force', async () => {
    await limit('category_id', bread, ['2026-10-01', '2026-12-01']);
    await limit('group_id', groupId, ['2026-10-01', null]);

    await refused([bread]);
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      'a limited category, a group without a limit',
      (): Promise<unknown> => limit('category_id', bread, ['2026-10-01', null]),
    ],
    [
      'a free category, a limited group',
      (): Promise<unknown> => limit('group_id', groupId, ['2026-10-01', null]),
    ],
    [
      'a limit that ended before today, a yearly group limit over it',
      async (): Promise<unknown> => [
        await limit('category_id', bread, ['2026-03-01', '2026-11-01']),
        await limit('group_id', groupId, ['2026-01-01', null], YEARLY),
      ],
    ],
    [
      'a limited category, a group limit that ended',
      async (): Promise<unknown> => [
        await limit('category_id', bread, ['2026-03-01', null]),
        await limit('group_id', groupId, ['2026-01-01', '2026-11-01']),
      ],
    ],
  ])('lets through: %s', async (_label, make) => {
    await make();
    const before = [await versions(bread), await versions(groupId)];

    await move([bread]);

    expect(await groupOf(bread)).toBe(groupId);
    expect([await versions(bread), await versions(groupId)]).toEqual(before);
  });

  it('categories already in the group are skipped', async () => {
    const inside = await category('Inside', groupId);
    await limit('category_id', inside, ['2026-10-01', null]);
    await limit('group_id', groupId, ['2026-10-01', null]);

    await move([inside, bread]);

    expect(await groupOf(bread)).toBe(groupId);
    expect(await versions(inside)).toEqual([['2026-10-01', null]]);
  });

  it('replaces the limit of the category', async () => {
    const id = await limit('category_id', bread, ['2026-10-01', null]);
    await limit('group_id', groupId, ['2026-10-01', null]);

    await move([bread], [id]);

    expect(await groupOf(bread)).toBe(groupId);
    expect(await versions(bread)).toEqual([['2026-10-01', '2026-11-01']]);
    expect(await versions(groupId)).toEqual([['2026-10-01', null]]);
  });

  it('an old confirmation does not cover a removed limit', async () => {
    const old = await limit('category_id', bread, ['2026-10-01', null]);
    await limit('group_id', groupId, ['2026-10-01', null]);
    const removed = await limits.remove(householdId, userId, bread, NOW);

    const { conflicts } = await refused([bread], [old]);

    expect(conflicts.map((l) => l.id)).toEqual([removed.id]);
    await move([bread], [removed.id]);
    expect(await groupOf(bread)).toBe(groupId);
    expect(await versions(bread)).toEqual([['2026-10-01', '2026-11-01']]);
  });

  it("ends the limit at the start of the group's period", async () => {
    const ids = [
      await limit('category_id', bread, ['2025-06-01', '2026-03-01']),
      await limit('category_id', bread, ['2026-03-01', null]),
    ];
    await limit('group_id', groupId, ['2026-01-01', null], YEARLY);

    expect((await refused([bread])).conflicts.map((l) => l.id)).toEqual(ids);

    await move([bread], ids);
    expect(await groupOf(bread)).toBe(groupId);
    expect(await versions(bread)).toEqual([['2025-06-01', '2026-01-01']]);
  });

  it('an unknown category comes first', async () => {
    await limit('category_id', bread, ['2026-10-01', null]);
    await limit('group_id', groupId, ['2026-10-01', null]);
    const before = await stored();

    await expect(move([bread, randomUUID()])).rejects.toBeInstanceOf(
      NotFoundException,
    );

    expect(await stored()).toEqual(before);
  });

  describe('under concurrency', () => {
    const ROUNDS = 5;

    const limitCategory = (category_id: string): Promise<unknown> =>
      limits.create(
        householdId,
        userId,
        { category_id, period_type: MONTHLY, amount: 50 },
        NOW,
      );

    it('a limit and a move at once: one wins', async () => {
      await limit('group_id', groupId, ['2026-10-01', null]);
      for (let round = 0; round < ROUNDS; round++) {
        const id = await category(`Round ${String(round)}`);

        const results = await Promise.allSettled([
          limitCategory(id),
          move([id]),
        ]);

        const errors = results.flatMap((r) =>
          r.status === 'rejected' ? [r.reason as unknown] : [],
        );
        expect(errors).toHaveLength(1);
        expect(errors[0]).toBeInstanceOf(ConflictException);
        expect([
          'category_in_limited_group',
          'move_conflicts_with_group_limit',
        ]).toContain(
          ((errors[0] as ConflictException).getResponse() as LimitConflict)
            .reason,
        );
      }
    });

    it('no deadlock with deleting the group', async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const gone = await group();
        const id = await category(`Round ${String(round)}`, gone);

        const results = await Promise.allSettled([
          limitCategory(id),
          new CategoryGroupService(orm.em.fork()).remove(
            gone,
            householdId,
            NOW,
          ),
        ]);

        expect(results.map((r) => r.status)).toEqual([
          'fulfilled',
          'fulfilled',
        ]);
      }
    });
  });
});
