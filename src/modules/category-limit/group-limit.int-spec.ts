import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import type { CategoryLimit } from '../../entities/category-limit.entity';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import {
  assertLimitAt,
  CarryStopKey,
  deleteCarryStop,
  insertCarryStop,
} from './carry-stops';
import {
  CategoryLimitChange,
  WriteCategoryLimitOptions,
} from './category-limit-write';
import { LimitTarget, TARGETS } from './limit-target';
// Through the barrel: other modules consume exactly this API.
import { writeCategoryLimit, writeLimit } from '.';

jest.setTimeout(30_000);

const { MONTHLY, QUARTERLY } = LimitPeriodType;

// A limit can target a group of categories (HAN-194): the same writes as for
// a category, on the group's own rows.
describe('limits of a category group (PostgreSQL)', () => {
  let orm: MikroORM;
  const userId = randomUUID();
  // A is the household under test, B another one.
  const a = randomUUID();
  const b = randomUUID();
  const households = [a, b];

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T> => orm.em.getConnection().execute(query, params) as Promise<T>;

  const inTx = <T>(run: (tx: EntityManager) => Promise<T>): Promise<T> =>
    orm.em.fork().transactional(run);

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Group limits', ?, 'x')`,
      [userId, `group-limits-${userId}@example.com`],
    );
    for (const id of households) {
      await sql(
        `insert into households (id, name, created_by, currency) values (?, 'Group limits', ?, 'EUR')`,
        [id, userId],
      );
    }
  });

  afterAll(async () => {
    await sql('delete from categories where household_id in (?, ?)', [a, b]);
    // Groups, limits and marks go with the household.
    await sql('delete from households where id in (?, ?)', [a, b]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  /** A live category of household A in `groupId`. */
  async function category(groupId: string): Promise<LimitTarget> {
    const id = randomUUID();
    await sql(
      `insert into categories (id, name, household_id, group_id) values (?, ?, ?, ?)`,
      [id, `Category ${id.slice(0, 8)}`, a, groupId],
    );
    return { type: 'category', id };
  }

  async function group(household = a, deleted = false): Promise<LimitTarget> {
    const id = randomUUID();
    await sql(
      `insert into category_groups (id, name, household_id, deleted_at) values (?, ?, ?, ?)`,
      [id, id, household, deleted ? new Date() : null],
    );
    return { type: 'group', id };
  }

  /** An open MONTHLY limit from 2026-10-01, written past the service. */
  const limitRow = (target: LimitTarget, household = a): Promise<unknown> =>
    sql(
      `insert into category_limits
         (household_id, ${TARGETS[target.type].column}, period_type, amount, currency, effective_from)
       values (?, ?, 'MONTHLY', 100, 'EUR', '2026-10-01')`,
      [household, target.id],
    );

  const marksOf = async (target: LimitTarget): Promise<unknown[][]> => {
    const rows = await sql<
      {
        period_type: string;
        period_start: string;
        created_by_id: string | null;
      }[]
    >(
      `select period_type, period_start::text as period_start, created_by_id
       from category_limit_carry_stops
       where ${TARGETS[target.type].column} = ? order by period_start`,
      [target.id],
    );
    return rows.map((r) => [r.period_type, r.period_start, r.created_by_id]);
  };

  // A target no write accepts, with a limit in force where it exists.
  const foreign: [string, () => Promise<LimitTarget>][] = [
    [
      'unknown',
      (): Promise<LimitTarget> =>
        Promise.resolve({ type: 'group', id: randomUUID() }),
    ],
    [
      "another household's",
      async (): Promise<LimitTarget> => {
        const target = await group(b);
        await limitRow(target, b);
        return target;
      },
    ],
    [
      'deleted',
      async (): Promise<LimitTarget> => {
        const target = await group(a, true);
        await limitRow(target);
        return target;
      },
    ],
  ];

  describe('marks', () => {
    const october = (target: LimitTarget): CarryStopKey => ({
      householdId: a,
      target,
      periodType: MONTHLY,
      periodStart: '2026-10-01',
    });

    it('marks and unmarks a period, both idempotent', async () => {
      const target = await group();
      const key = october(target);

      await inTx((tx) => insertCarryStop(tx, key, userId));
      await inTx((tx) => insertCarryStop(tx, key, userId));
      expect(await marksOf(target)).toEqual([[MONTHLY, '2026-10-01', userId]]);

      await inTx((tx) => deleteCarryStop(tx, key));
      await inTx((tx) => deleteCarryStop(tx, key));
      expect(await marksOf(target)).toEqual([]);
    });

    it("a mark of the group does not touch the category's", async () => {
      const target = await group();
      const member = await category(target.id);
      await inTx((tx) => insertCarryStop(tx, october(member), userId));

      await inTx((tx) => insertCarryStop(tx, october(target), userId));
      await inTx((tx) => deleteCarryStop(tx, october(target)));

      expect(await marksOf(member)).toEqual([[MONTHLY, '2026-10-01', userId]]);
    });

    it('accepts a period the limit covers', async () => {
      const target = await group();
      await limitRow(target);

      await expect(
        inTx((tx) => assertLimitAt(tx, october(target))),
      ).resolves.toBeUndefined();
    });

    it.each([
      [MONTHLY, '2026-09-01'],
      [QUARTERLY, '2026-10-01'],
    ])('404 without a %s limit on %s', async (periodType, periodStart) => {
      const target = await group();
      await limitRow(target);

      await expect(
        inTx((tx) =>
          assertLimitAt(tx, {
            householdId: a,
            target,
            periodType,
            periodStart,
          }),
        ),
      ).rejects.toThrow(
        new NotFoundException(
          `Category group with ID ${target.id} has no ${periodType} limit on ${periodStart}`,
        ),
      );
    });

    it.each(foreign)('404: %s group', async (_label, make) => {
      const target = await make();

      await expect(
        inTx((tx) => assertLimitAt(tx, october(target))),
      ).rejects.toThrow(
        new NotFoundException(`Category group with ID ${target.id} not found`),
      );
    });
  });

  describe('writes', () => {
    const REMOVE: CategoryLimitChange = { kind: 'remove' };
    const set = (
      period_type: LimitPeriodType,
      amount: number,
    ): CategoryLimitChange => ({ kind: 'set', period_type, amount });

    /** Writes `change` to the target on `today`, in its own transaction. */
    const write = (
      target: LimitTarget,
      change: CategoryLimitChange,
      today: string,
      opts: Partial<WriteCategoryLimitOptions> = {},
    ): Promise<CategoryLimit | null> =>
      inTx((tx) =>
        writeLimit(tx, { householdId: a, target }, change, {
          userId,
          today,
          ...opts,
        }),
      );

    interface Row {
      category_id: string | null;
      period_type: string;
      amount: number;
      currency: string;
      effective_from: string;
      effective_to: string | null;
      created_by_id: string | null;
    }
    /** The target's versions, oldest first. */
    const versionsOf = (target: LimitTarget): Promise<Row[]> =>
      sql<Row[]>(
        `select category_id, period_type, amount::float8 as amount, currency,
                effective_from::text as effective_from,
                effective_to::text as effective_to, created_by_id
         from category_limits
         where ${TARGETS[target.type].column} = ? order by effective_from`,
        [target.id],
      );
    const intervals = async (target: LimitTarget): Promise<unknown[][]> =>
      (await versionsOf(target)).map((v) => [
        v.period_type,
        v.amount,
        v.effective_from,
        v.effective_to,
      ]);

    it('sets a limit from the start of the period', async () => {
      const target = await group();

      const row = await write(target, set(MONTHLY, 300), '2026-11-15');

      expect(row).toMatchObject({
        period_type: MONTHLY,
        effective_from: '2026-11-01',
        effective_to: null,
      });
      expect(await versionsOf(target)).toEqual([
        {
          category_id: null,
          period_type: MONTHLY,
          amount: 300,
          currency: 'EUR',
          effective_from: '2026-11-01',
          effective_to: null,
          created_by_id: userId,
        },
      ]);
    });

    it('replaces it within the period', async () => {
      const target = await group();
      await write(target, set(MONTHLY, 300), '2026-11-15');
      await write(target, set(MONTHLY, 400), '2026-11-15');

      expect(await intervals(target)).toEqual([
        [MONTHLY, 400, '2026-11-01', null],
      ]);
    });

    it('closes the old version in a later period', async () => {
      const target = await group();
      await write(target, set(MONTHLY, 300), '2026-10-10');
      await write(target, set(MONTHLY, 400), '2026-11-15');

      expect(await intervals(target)).toEqual([
        [MONTHLY, 300, '2026-10-01', '2026-11-01'],
        [MONTHLY, 400, '2026-11-01', null],
      ]);
    });

    it('month → quarter rewrites from the quarter start', async () => {
      const target = await group();
      await write(target, set(MONTHLY, 300), '2026-09-10');
      await write(target, set(MONTHLY, 350), '2026-10-10');
      await write(target, set(QUARTERLY, 900), '2026-11-15');

      expect(await intervals(target)).toEqual([
        [MONTHLY, 300, '2026-09-01', '2026-10-01'],
        [QUARTERLY, 900, '2026-10-01', null],
      ]);
    });

    it('takes the household currency of the write', async () => {
      const target = await group();
      await write(target, set(MONTHLY, 300), '2026-10-10');
      try {
        await sql(`update households set currency = 'MDL' where id = ?`, [a]);
        await write(target, set(MONTHLY, 5000), '2026-11-15');
      } finally {
        await sql(`update households set currency = 'EUR' where id = ?`, [a]);
      }

      expect((await versionsOf(target)).map((v) => v.currency)).toEqual([
        'EUR',
        'MDL',
      ]);
    });

    it('removing closes the period and marks it; setting again clears the mark', async () => {
      const target = await group();
      await write(target, set(MONTHLY, 300), '2026-11-15');

      const closed = await write(target, REMOVE, '2026-11-15');
      expect(closed?.effective_to).toBe('2026-12-01');
      expect(await marksOf(target)).toEqual([[MONTHLY, '2026-11-01', userId]]);

      await write(target, set(MONTHLY, 500), '2026-11-20');
      expect(await intervals(target)).toEqual([
        [MONTHLY, 500, '2026-11-01', null],
      ]);
      expect(await marksOf(target)).toEqual([]);
    });

    // HAN-157: the new limit starts from zero, though it chains to the old.
    it('a limit set after the old one expired marks the seam', async () => {
      const target = await group();
      await write(target, set(MONTHLY, 100), '2026-09-05');
      await write(target, REMOVE, '2026-11-15');
      await write(target, set(QUARTERLY, 300), '2026-12-05');

      expect(await intervals(target)).toEqual([
        [MONTHLY, 100, '2026-09-01', '2026-10-01'],
        [QUARTERLY, 300, '2026-10-01', null],
      ]);
      expect(await marksOf(target)).toEqual([
        [MONTHLY, '2026-09-01', userId],
        [MONTHLY, '2026-11-01', userId],
      ]);
    });

    it('409 when forbidOpen meets an open limit', async () => {
      const target = await group();
      await write(target, set(MONTHLY, 300), '2026-11-15');

      await expect(
        write(target, set(MONTHLY, 400), '2026-11-15', { forbidOpen: true }),
      ).rejects.toThrow(
        new ConflictException(
          `Category group with ID ${target.id} already has a limit`,
        ),
      );
      expect(await intervals(target)).toEqual([
        [MONTHLY, 300, '2026-11-01', null],
      ]);
    });

    it.each([
      ['set', set(MONTHLY, 300)],
      ['remove', REMOVE],
    ])('404 when requireOpen meets none: %s', async (_label, change) => {
      const target = await group();

      await expect(
        write(target, change, '2026-11-15', { requireOpen: true }),
      ).rejects.toThrow(
        new NotFoundException(
          `Category group with ID ${target.id} has no limit`,
        ),
      );
      expect(await versionsOf(target)).toEqual([]);
    });

    it.each(foreign)('404: %s group', async (_label, make) => {
      const target = await make();
      const before = await versionsOf(target);

      await expect(
        write(target, set(MONTHLY, 300), '2026-11-15'),
      ).rejects.toThrow(
        new NotFoundException(`Category group with ID ${target.id} not found`),
      );
      expect(await versionsOf(target)).toEqual(before);
    });

    it('two creates at once: one wins', async () => {
      const target = await group();

      const results = await Promise.allSettled(
        [300, 400].map((amount) =>
          write(target, set(MONTHLY, amount), '2026-11-15', {
            forbidOpen: true,
          }),
        ),
      );

      const rejected = results.filter((r) => r.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toBeInstanceOf(ConflictException);
      expect(await versionsOf(target)).toHaveLength(1);
    });

    it("a limit of the group does not touch the category's, nor the other way", async () => {
      const target = await group();
      // In another group: limits of both at once are refused (HAN-169).
      const member = await category((await group()).id);
      const writeMember = (amount: number): Promise<unknown> =>
        inTx((tx) =>
          writeCategoryLimit(tx, a, member.id, set(MONTHLY, amount), {
            userId,
            today: '2026-11-15',
          }),
        );
      await writeMember(100);

      await write(target, set(MONTHLY, 400), '2026-11-15');
      await write(target, REMOVE, '2026-11-15');
      expect(await intervals(member)).toEqual([
        [MONTHLY, 100, '2026-11-01', null],
      ]);
      expect(await marksOf(member)).toEqual([]);

      await writeMember(150);
      expect(await intervals(target)).toEqual([
        [MONTHLY, 400, '2026-11-01', '2026-12-01'],
      ]);
      expect(await marksOf(target)).toEqual([[MONTHLY, '2026-11-01', userId]]);
    });
  });
});
