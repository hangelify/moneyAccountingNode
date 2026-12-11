import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import {
  assertLimitAt,
  CarryStopKey,
  deleteCarryStop,
  insertCarryStop,
} from './carry-stops';
import { LimitTarget, TARGETS } from './limit-target';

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
      [id, `Category ${id}`, a, groupId],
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

    it.each(foreign)('404 for an %s group', async (_label, make) => {
      const target = await make();

      await expect(
        inTx((tx) => assertLimitAt(tx, october(target))),
      ).rejects.toThrow(
        new NotFoundException(`Category group with ID ${target.id} not found`),
      );
    });
  });
});
