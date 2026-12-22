import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/core';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Test } from '@nestjs/testing';
import { Category } from '../../entities/category.entity';
import { CategoryGroup } from '../../entities/category-group.entity';
import { Household } from '../../entities/household.entity';
import { User } from '../../entities/user.entity';
import { Currency } from '../../types/currency.enum';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import { writeLimit } from '../category-limit';
import { CategoryGroupService } from './category-group.service';

jest.setTimeout(30_000);

// The locks of a change of categories' group (HAN-192): the group row first,
// then its categories by id.
describe('category group membership under concurrency (PostgreSQL)', () => {
  let orm: MikroORM;
  let userId: string;
  let householdId: string;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [
        MikroOrmModule.forRoot({
          driver: PostgreSqlDriver,
          host: process.env['DB_HOST'] ?? 'localhost',
          port: parseInt(process.env['DB_PORT'] ?? '5432', 10),
          user: process.env['DB_USER'] ?? 'postgres',
          password: process.env['DB_PASSWORD'] ?? 'postgres',
          dbName: process.env['DB_NAME'] ?? 'accounting',
          entities: ['./dist/**/*.entity.js'],
          entitiesTs: ['./src/**/*.entity.ts'],
          allowGlobalContext: true,
        }),
      ],
    }).compile();
    orm = mod.get(MikroORM);

    const em = orm.em.fork();
    const user = em.create(User, {
      first_name: 'Membership',
      email: `han-192-membership-${randomUUID()}@example.com`,
      password: 'x',
    } as never);
    const household = em.create(Household, {
      name: 'HAN-192 membership',
      currency: Currency.EUR,
      created_by: user,
    } as never);
    await em.flush();
    userId = user.id;
    householdId = household.id;
  });

  afterAll(async () => {
    await sql('delete from categories where household_id = ?', [householdId]);
    await sql('delete from households where id = ?', [householdId]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  function sql<T = unknown>(query: string, params: unknown[] = []): Promise<T> {
    return orm.em.fork().getConnection().execute(query, params) as Promise<T>;
  }

  const service = (): CategoryGroupService =>
    new CategoryGroupService(orm.em.fork());

  /** A group and two categories sorted by id, in the group if `inside`. */
  async function makeGroup(
    inside: boolean,
  ): Promise<{ groupId: string; a: string; b: string }> {
    const em = orm.em.fork();
    const group = em.create(CategoryGroup, {
      name: randomUUID(),
      household: householdId,
    } as never);
    const categories = [1, 2].map(() =>
      em.create(Category, {
        name: randomUUID(),
        household: householdId,
        group: inside ? group : null,
      } as never),
    );
    await em.flush();
    const [a, b] = categories.map((c) => c.id).sort() as [string, string];
    return { groupId: group.id, a, b };
  }

  /** Runs `during` while another transaction holds the category row. */
  async function whileLocked(
    categoryId: string,
    during: () => Promise<void>,
    lock: 'for update' | 'for key share' = 'for update',
  ): Promise<void> {
    await orm.em.fork().transactional(async (tx) => {
      await tx
        .getConnection()
        .execute(
          `select id from categories where id = ? ${lock}`,
          [categoryId],
          'all',
          tx.getTransactionContext(),
        );
      await during();
    });
  }

  /** Some backend is queued on a lock; spec files run one at a time. */
  async function waitingOnLock(): Promise<void> {
    const deadline = Date.now() + 5_000;
    const query = `select 1 from pg_stat_activity
                    where datname = current_database()
                      and wait_event_type = 'Lock'`;
    while ((await sql<unknown[]>(query)).length === 0) {
      if (Date.now() > deadline) throw new Error('nobody waits on a lock');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  const groupIdOf = async (categoryId: string): Promise<string | null> => {
    const rows = await sql<{ group_id: string | null }[]>(
      'select group_id from categories where id = ?',
      [categoryId],
    );
    return rows[0]?.group_id ?? null;
  };

  it('leaves no category on a group deleted during the move', async () => {
    const { groupId, a } = await makeGroup(false);
    const running: Promise<unknown>[] = [];

    await whileLocked(a, async () => {
      running.push(service().assignCategories(groupId, householdId, [a]));
      await waitingOnLock();
      running.push(service().remove(groupId, householdId));
      // Long enough for the delete to finish if it did not wait for the move.
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await Promise.all(running);

    expect(await groupIdOf(a)).toBeNull();
    const group = await orm.em.fork().findOneOrFail(CategoryGroup, groupId);
    expect(group.deleted_at).toBeInstanceOf(Date);
  });

  it.each([
    [
      'a move',
      (groupId: string, ids: string[]): Promise<unknown> =>
        service().assignCategories(groupId, householdId, ids),
    ],
    [
      'a group delete',
      (groupId: string): Promise<unknown> =>
        service().remove(groupId, householdId),
    ],
  ])('%s locks categories by id', async (_label, run) => {
    const { groupId, a, b } = await makeGroup(true);
    let running: Promise<unknown> | undefined;

    await whileLocked(a, async () => {
      running = run(groupId, [b, a]);
      await waitingOnLock();
      // It waits for the lower id and has not locked the higher one yet.
      const free = await sql<{ id: string }[]>(
        'select id from categories where id = ? for update skip locked',
        [b],
      );
      expect(free).toEqual([{ id: b }]);
    });
    await running;
  });

  // Saving a bill line locks its category FOR KEY SHARE, in line order: if a
  // group change waited for that lock, the two could deadlock.
  it.each([
    [
      'a move',
      (groupId: string, id: string): Promise<unknown> =>
        service().assignCategories(groupId, householdId, [id]),
      false,
    ],
    [
      'taking a category out',
      (groupId: string, id: string): Promise<unknown> =>
        service().removeCategory(groupId, householdId, id),
      true,
    ],
    [
      'a group delete',
      (groupId: string): Promise<unknown> =>
        service().remove(groupId, householdId),
      true,
    ],
  ])(
    '%s does not wait for a bill being saved with the category',
    async (_label, run, inside) => {
      const { groupId, a } = await makeGroup(inside);
      let running: Promise<unknown> | undefined;
      let finished = false;

      await whileLocked(
        a,
        async () => {
          running = run(groupId, a).then(() => {
            finished = true;
          });
          const deadline = Date.now() + 2_000;
          while (!finished && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          expect(finished).toBe(true);
        },
        'for key share',
      ).finally(() => running);

      expect(await groupIdOf(a)).toBe(inside ? null : groupId);
    },
  );

  it('ungroups deleted categories of a deleted group too', async () => {
    const { groupId, a } = await makeGroup(true);
    await sql('update categories set deleted_at = now() where id = ?', [a]);

    await service().remove(groupId, householdId);

    expect(await groupIdOf(a)).toBeNull();
  });

  // The limit is closed before the categories are locked (HAN-194).
  it('a failed delete leaves the limit and the group', async () => {
    const { groupId, a } = await makeGroup(true);
    await sql(
      `insert into category_limits
         (household_id, group_id, period_type, amount, currency, effective_from)
       values (?, ?, 'MONTHLY', 100, 'EUR', '2026-01-01')`,
      [householdId, groupId],
    );
    let outcome: Promise<unknown> | undefined;

    await whileLocked(a, async () => {
      outcome = service()
        .remove(groupId, householdId)
        .then(
          () => 'deleted',
          (error: unknown) => error,
        );
      await waitingOnLock();
      await sql(
        `select pg_cancel_backend(pid) from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`,
      );
      await outcome;
    });

    expect(await outcome).toMatchObject({ code: '57014' });
    expect(
      await sql('select effective_to from category_limits where group_id = ?', [
        groupId,
      ]),
    ).toEqual([{ effective_to: null }]);
    expect(
      await sql(
        'select id from category_limit_carry_stops where group_id = ?',
        [groupId],
      ),
    ).toEqual([]);
    expect(await groupIdOf(a)).toBe(groupId);
    const group = await orm.em.fork().findOneOrFail(CategoryGroup, groupId);
    expect(group.deleted_at).toBeNull();
  });

  it('a limit set during the delete never stays open on the deleted group', async () => {
    const { groupId } = await makeGroup(true);

    const [removed, written] = await Promise.allSettled([
      service().remove(groupId, householdId),
      orm.em
        .fork()
        .transactional((tx) =>
          writeLimit(
            tx,
            { householdId, target: { type: 'group', id: groupId } },
            { kind: 'set', period_type: LimitPeriodType.MONTHLY, amount: 100 },
            { userId: null, today: '2026-11-15' },
          ),
        ),
    ]);

    expect(removed.status).toBe('fulfilled');
    if (written.status === 'rejected') {
      expect(written.reason).toBeInstanceOf(NotFoundException);
    }
    expect(
      await sql(
        'select id from category_limits where group_id = ? and effective_to is null',
        [groupId],
      ),
    ).toEqual([]);
  });
});
