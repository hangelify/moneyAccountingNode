import { randomUUID } from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { EntityManager, MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import { CategoryLimitDto, CategoryLimitService, writeCategoryLimit } from '.';

jest.setTimeout(30_000);

const at = (day: string): Date => new Date(`${day}T10:00:00Z`);
const NOW = at('2026-11-15');
const { MONTHLY, YEARLY } = LimitPeriodType;

interface LimitConflict {
  statusCode: number;
  message: string;
  reason: string;
  conflicts: CategoryLimitDto[];
}

// A limit is set on a group or on its categories, never on both (HAN-169).
describe('the group or category rule of limits (PostgreSQL)', () => {
  let orm: MikroORM;
  let service: CategoryLimitService;
  let householdId: string;
  let groupId: string;
  let bread: string;
  let dairy: string;
  const userId = randomUUID();
  const households: string[] = [];

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T> => orm.em.getConnection().execute(query, params) as Promise<T>;

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    service = new CategoryLimitService(orm.em);
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Rule', ?, 'x')`,
      [userId, `limit-rule-${userId}@example.com`],
    );
  });

  beforeEach(async () => {
    householdId = await household();
    groupId = await group('Groceries');
    bread = await category('Bread', groupId);
    dairy = await category('Dairy', groupId);
  });

  afterEach(async () => {
    for (const id of households.splice(0)) {
      await sql('delete from categories where household_id = ?', [id]);
      // Groups, limits and marks go with the household.
      await sql('delete from households where id = ?', [id]);
    }
  });

  afterAll(async () => {
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  async function household(): Promise<string> {
    const id = randomUUID();
    households.push(id);
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'Rule', ?, 'EUR')`,
      [id, userId],
    );
    return id;
  }

  async function group(name: string): Promise<string> {
    const id = randomUUID();
    await sql(
      'insert into category_groups (id, name, household_id) values (?, ?, ?)',
      [id, name, householdId],
    );
    return id;
  }

  async function category(
    name: string,
    inGroup: string | null,
    owner = householdId,
  ): Promise<string> {
    const id = randomUUID();
    await sql(
      'insert into categories (id, name, household_id, group_id) values (?, ?, ?, ?)',
      [id, name, owner, inGroup],
    );
    return id;
  }

  /** A limit of 100 written past the service; returns its id. */
  async function limit(
    target: { category: string } | { group: string },
    from: string,
    to: string | null = null,
    period = MONTHLY,
  ): Promise<string> {
    const id = randomUUID();
    const [column, targetId] =
      'category' in target
        ? ['category_id', target.category]
        : ['group_id', target.group];
    await sql(
      `insert into category_limits
         (id, household_id, ${column}, period_type, amount, currency, effective_from, effective_to)
       select ?, household_id, id, ?, 100, 'EUR', ?, ?
       from ${column === 'group_id' ? 'category_groups' : 'categories'} where id = ?`,
      [id, period, from, to, targetId],
    );
    return id;
  }

  /** Versions of a category or a group: `[from, to]`, oldest first. */
  async function versions(target: string): Promise<(string | null)[][]> {
    const rows = await sql<{ f: string; t: string | null }[]>(
      `select effective_from::text as f, effective_to::text as t
       from category_limits where category_id = ? or group_id = ?
       order by effective_from`,
      [target, target],
    );
    return rows.map((r) => [r.f, r.t]);
  }

  /** Every limit and mark of the household, as stored. */
  const stored = (): Promise<unknown> =>
    sql(
      `select to_jsonb(l) as row from category_limits l where household_id = ?
       union all
       select to_jsonb(s) from category_limit_carry_stops s where household_id = ?
       order by 1`,
      [householdId, householdId],
    );

  const body = (
    amount: number,
    ids?: string[],
    period_type = MONTHLY,
  ): {
    period_type: LimitPeriodType;
    amount: number;
    replace_limit_ids?: string[];
  } => ({
    period_type,
    amount,
    ...(ids ? { replace_limit_ids: ids } : {}),
  });

  const limitGroup = (
    ids?: string[],
    period = MONTHLY,
  ): Promise<CategoryLimitDto> =>
    service.createForGroup(
      { householdId, groupId },
      userId,
      body(400, ids, period),
      NOW,
    );

  const limitCategory = (
    category_id: string,
    ids?: string[],
  ): Promise<CategoryLimitDto> =>
    service.create(householdId, userId, { category_id, ...body(50, ids) }, NOW);

  /** The 409 body of a refused write, which must have written nothing. */
  async function refused(
    write: () => Promise<unknown>,
  ): Promise<LimitConflict> {
    const before = await stored();
    const error: unknown = await write().then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConflictException);
    expect(await stored()).toEqual(before);
    return (error as ConflictException).getResponse() as LimitConflict;
  }

  const idsOf = (conflict: LimitConflict): string[] =>
    conflict.conflicts.map((l) => l.id);

  /** Some backend is queued on a lock; spec files run one at a time. */
  async function waitingOnLock(): Promise<void> {
    const deadline = Date.now() + 5_000;
    const query = `select 1 from pg_stat_activity
                    where datname = current_database() and wait_event_type = 'Lock'`;
    while ((await sql<unknown[]>(query)).length === 0) {
      if (Date.now() > deadline) throw new Error('nobody waits on a lock');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  describe('refuses', () => {
    it('a group whose categories have limits', async () => {
      await limit({ category: bread }, '2026-10-01');
      await limit({ category: dairy }, '2026-10-01');

      const conflict = await refused(() => limitGroup());

      expect(conflict).toEqual({
        statusCode: 409,
        message: 'Categories of the group have limits',
        reason: 'group_has_category_limits',
        conflicts: await service.list(householdId, false, NOW),
      });
      expect(conflict.conflicts.map((l) => l.target.name)).toEqual([
        'Bread',
        'Dairy',
      ]);
    });

    it('a category whose group has a limit', async () => {
      const id = await limit({ group: groupId }, '2026-10-01');

      const conflict = await refused(() => limitCategory(bread));

      expect(conflict).toMatchObject({
        statusCode: 409,
        reason: 'category_in_limited_group',
        conflicts: [
          { id, target: { type: 'group', id: groupId, name: 'Groceries' } },
        ],
      });
    });

    it('a removed limit still in force', async () => {
      await limit({ category: bread }, '2026-10-01');
      const { id } = await service.remove(householdId, userId, bread, NOW);
      expect(await versions(bread)).toEqual([['2026-10-01', '2026-12-01']]);

      expect(idsOf(await refused(() => limitGroup()))).toEqual([id]);

      await limitGroup([id]);
      expect(await versions(bread)).toEqual([['2026-10-01', '2026-11-01']]);
    });

    it('a change of type that reaches back', async () => {
      await limit({ group: groupId }, '2026-11-01');
      const id = await limit({ category: bread }, '2026-02-01', '2026-11-01');
      const update = (period: LimitPeriodType): Promise<CategoryLimitDto> =>
        service.updateForGroup(
          { householdId, groupId },
          userId,
          body(450, undefined, period),
          NOW,
        );

      expect(await update(MONTHLY)).toMatchObject({ amount: 450 });
      expect(await refused(() => update(YEARLY))).toMatchObject({
        reason: 'group_has_category_limits',
        conflicts: [{ id }],
      });
    });

    it('lists every version a yearly limit covers', async () => {
      const first = await limit(
        { category: bread },
        '2025-06-01',
        '2026-03-01',
      );
      const second = await limit({ category: bread }, '2026-03-01');

      const conflict = await refused(() => limitGroup(undefined, YEARLY));
      expect(idsOf(conflict)).toEqual([first, second]);

      await limitGroup([first, second], YEARLY);
      expect(await versions(bread)).toEqual([['2025-06-01', '2026-01-01']]);
      expect(await versions(groupId)).toEqual([['2026-01-01', null]]);
    });
  });

  describe('lets through', () => {
    it('a limit that ended on the start', async () => {
      await limit({ category: bread }, '2026-09-01', '2026-11-01');

      await limitGroup();

      expect(await versions(groupId)).toEqual([['2026-11-01', null]]);
      expect(await versions(bread)).toEqual([['2026-09-01', '2026-11-01']]);
    });

    it('limits that are not in the way', async () => {
      const elsewhere = await category('Soap', await group('Home'));
      await limit({ category: elsewhere }, '2026-10-01');
      await limit({ category: bread }, '2026-10-01', '2026-12-01');
      await sql('update categories set deleted_at = now() where id = ?', [
        bread,
      ]);

      await limitGroup();

      expect(await versions(elsewhere)).toEqual([['2026-10-01', null]]);
      expect(await versions(bread)).toEqual([['2026-10-01', '2026-12-01']]);
    });
  });

  it('404 and the second limit come first', async () => {
    await limit({ category: bread }, '2026-10-01');
    const scope = { householdId, groupId };
    await expect(
      service.updateForGroup(scope, userId, body(1), NOW),
    ).rejects.toBeInstanceOf(NotFoundException);

    await limit({ group: groupId }, '2026-10-01');
    expect(await refused(() => limitGroup())).not.toHaveProperty('reason');
  });

  describe('replaces', () => {
    it('the limits of the categories', async () => {
      const soap = await category('Soap', null);
      await limit({ category: soap }, '2026-10-01');
      const ids = [
        await limit({ category: bread }, '2026-10-01'),
        await limit({ category: dairy }, '2026-11-01'),
      ];

      expect(await limitGroup(ids)).toMatchObject({
        target: { type: 'group', id: groupId },
        amount: 400,
        effective_from: '2026-11-01',
        effective_to: null,
      });

      expect(await versions(bread)).toEqual([['2026-10-01', '2026-11-01']]);
      expect(await versions(dairy)).toEqual([]);
      expect(await versions(soap)).toEqual([['2026-10-01', null]]);
    });

    it('the limit of the group', async () => {
      const id = await limit({ group: groupId }, '2026-10-01');

      await limitCategory(bread, [id]);

      expect(await versions(groupId)).toEqual([['2026-10-01', '2026-11-01']]);
      expect(await versions(bread)).toEqual([['2026-11-01', null]]);
      expect(await versions(dairy)).toEqual([]);
    });

    it('ends a yearly limit at the start of the month', async () => {
      const id = await limit({ category: bread }, '2026-01-01', null, YEARLY);

      await limitGroup([id]);

      expect(await versions(bread)).toEqual([['2026-01-01', '2026-11-01']]);
    });

    it('going back in the same period continues the balance', async () => {
      const id = await limit({ category: bread }, '2026-10-01');
      const ofGroup = await limitGroup([id]);

      await limitCategory(bread, [ofGroup.id]);

      // The versions meet and no mark parts them, so the chain goes on.
      expect(await versions(bread)).toEqual([
        ['2026-10-01', '2026-11-01'],
        ['2026-11-01', null],
      ]);
      expect(await versions(groupId)).toEqual([]);
      expect(
        await sql(
          'select id from category_limit_carry_stops where household_id = ?',
          [householdId],
        ),
      ).toEqual([]);
    });
  });

  describe('confirmation', () => {
    it('an incomplete one changes nothing', async () => {
      const first = await limit({ category: bread }, '2026-10-01');
      const second = await limit({ category: dairy }, '2026-10-01');

      expect(idsOf(await refused(() => limitGroup([first])))).toEqual([
        first,
        second,
      ]);
    });

    it('an old one does not cover a changed limit', async () => {
      const old = await limit({ category: bread }, '2026-11-01');
      const changed = await service.update(
        householdId,
        userId,
        bread,
        body(120),
        NOW,
      );

      expect(idsOf(await refused(() => limitGroup([old])))).toEqual([
        changed.id,
      ]);
    });

    it('an old one does not cover a removed limit', async () => {
      const old = await limit({ category: bread }, '2026-10-01');
      const other = await limit({ category: dairy }, '2026-10-01');
      const removed = await service.remove(householdId, userId, bread, NOW);

      const conflict = await refused(() => limitGroup([old, other]));

      expect(conflict.conflicts).toMatchObject([
        { id: removed.id, effective_to: '2026-12-01' },
        { id: other, effective_to: null },
      ]);
      await limitGroup(idsOf(conflict));
      expect(await versions(bread)).toEqual([['2026-10-01', '2026-11-01']]);
      expect(await versions(dairy)).toEqual([['2026-10-01', '2026-11-01']]);
    });

    it('an old one does not cover a removed limit of the group', async () => {
      const old = await limit({ group: groupId }, '2026-10-01');
      await service.removeForGroup({ householdId, groupId }, userId, NOW);

      const conflict = await refused(() => limitCategory(bread, [old]));

      expect(conflict.reason).toBe('category_in_limited_group');
      expect(idsOf(conflict)).not.toContain(old);
      await limitCategory(bread, idsOf(conflict));
      expect(await versions(groupId)).toEqual([['2026-10-01', '2026-11-01']]);
    });

    it('extra ids are harmless', async () => {
      const id = await limit({ category: bread }, '2026-10-01');
      const foreign = await category('Foreign', null, await household());
      const foreignLimit = await limit({ category: foreign }, '2026-10-01');

      await limitGroup([id, foreignLimit, randomUUID()]);

      expect(await versions(foreign)).toEqual([['2026-10-01', null]]);
      expect(await versions(groupId)).toEqual([['2026-11-01', null]]);
    });

    it('accepts ids in upper case', async () => {
      const id = await limit({ category: bread }, '2026-10-01');

      await limitGroup([id.toUpperCase()]);

      expect(await versions(groupId)).toEqual([['2026-11-01', null]]);
    });
  });

  describe('under concurrency', () => {
    const ROUNDS = 5;

    it('two requests at once: one wins', async () => {
      for (let round = 0; round < ROUNDS; round++) {
        groupId = await group(`Round ${String(round)}`);
        const member = await category(`Round ${String(round)}`, groupId);

        const results = await Promise.allSettled([
          limitGroup(),
          limitCategory(member),
        ]);

        const errors = results.flatMap((r) =>
          r.status === 'rejected' ? [r.reason as unknown] : [],
        );
        expect(errors).toHaveLength(1);
        expect(errors[0]).toBeInstanceOf(ConflictException);
        expect([
          'group_has_category_limits',
          'category_in_limited_group',
        ]).toContain(
          ((errors[0] as ConflictException).getResponse() as LimitConflict)
            .reason,
        );
      }
    });

    it('a removal and a replacement at once: one wins', async () => {
      for (let round = 0; round < ROUNDS; round++) {
        groupId = await group(`Removal ${String(round)}`);
        const member = await category(`Removal ${String(round)}`, groupId);
        const id = await limit({ category: member }, '2026-10-01');

        const [removal, replacement] = await Promise.allSettled([
          service.remove(householdId, userId, member, NOW),
          limitGroup([id]),
        ]);

        if (removal.status === 'fulfilled') {
          expect(replacement).toMatchObject({
            status: 'rejected',
            reason: expect.any(ConflictException) as unknown,
          });
        } else {
          expect(removal.reason).toBeInstanceOf(NotFoundException);
          expect(replacement.status).toBe('fulfilled');
        }
      }
    });

    // A group delete and a move lock the group first: the other order here
    // could deadlock with them.
    it('locks the group before the category', async () => {
      let running: Promise<unknown> | undefined;

      await orm.em.fork().transactional(async (tx) => {
        await tx
          .getConnection()
          .execute(
            'select id from categories where id = ? for update',
            [bread],
            'all',
            tx.getTransactionContext(),
          );
        running = limitCategory(bread);
        await waitingOnLock();
        expect(
          await sql(
            'select id from category_groups where id = ? for update skip locked',
            [groupId],
          ),
        ).toEqual([]);
      });
      await running;

      expect(await versions(bread)).toEqual([['2026-11-01', null]]);
    });

    it('no deadlock with deleting the category', async () => {
      const remove = (id: string): Promise<void> =>
        orm.em.fork().transactional(async (tx: EntityManager) => {
          await writeCategoryLimit(
            tx,
            householdId,
            id,
            { kind: 'remove' },
            { userId: null, today: '2026-11-15' },
          );
          await tx
            .getConnection()
            .execute(
              'update categories set deleted_at = now() where id = ?',
              [id],
              'run',
              tx.getTransactionContext(),
            );
        });
      for (let round = 0; round < ROUNDS; round++) {
        groupId = await group(`Round ${String(round)}`);
        const member = await category(`Round ${String(round)}`, groupId);
        const id = await limit({ category: member }, '2026-10-01');

        const results = await Promise.allSettled([
          limitGroup([id]),
          remove(member),
        ]);

        expect(results.map((r) => r.status)).toEqual([
          'fulfilled',
          'fulfilled',
        ]);
        // Replaced, or closed by the delete: never left open.
        expect((await versions(member)).map(([, to]) => to)).not.toContain(
          null,
        );
        expect(await versions(groupId)).toEqual([['2026-11-01', null]]);
      }
    });
  });
});
