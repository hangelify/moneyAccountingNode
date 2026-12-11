import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  ForbiddenException,
  GoneException,
  NotFoundException,
} from '@nestjs/common';
import { MikroORM, RequestContext } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { HouseholdMember } from '../../entities/household-member.entity';
import { CategoryDefaultsService } from '../category';
import { HouseholdService } from './household.service';
import type { DeleteHouseholdResponseDto } from './dto/delete-household-response.dto';

jest.setTimeout(30_000);

// HAN-159: deleting a shared budget copies it for every member without
// deadlocking concurrent writes and without losing a concurrent join.
describe('shared household delete concurrency (PostgreSQL)', () => {
  let orm: MikroORM;
  let service: HouseholdService;

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T> => orm.em.getConnection().execute(query, params) as Promise<T>;

  async function one<T>(query: string, params: unknown[] = []): Promise<T> {
    const row = (await sql<T[]>(query, params))[0];
    if (row === undefined) throw new Error(`no row: ${query}`);
    return row;
  }

  async function user(): Promise<{ id: string; email: string }> {
    const id = randomUUID();
    const email = `shared-del-${id}@example.com`;
    await sql(
      `insert into users (id, first_name, email, password, currency, email_verified_at)
       values (?, 'Conc', ?, 'x', 'EUR', now())`,
      [id, email],
    );
    return { id, email };
  }

  async function household(ownerId: string, name: string): Promise<string> {
    const h = await one<{ id: string }>(
      `insert into households (name, created_by, currency) values (?, ?, 'EUR') returning id`,
      [name, ownerId],
    );
    await sql(
      `insert into household_members (household_id, user_id, role) values (?, ?, 'owner')`,
      [h.id, ownerId],
    );
    return h.id;
  }

  const addMember = (hid: string, uid: string): Promise<unknown> =>
    sql(
      `insert into household_members (household_id, user_id, role) values (?, ?, 'member')`,
      [hid, uid],
    );

  interface Shared {
    owner: string;
    hid: string;
    b: string;
    c: string;
  }

  /** Owner (with a spare household) plus members B and C. */
  async function shared(): Promise<Shared> {
    const owner = (await user()).id;
    await household(owner, 'Spare');
    const hid = await household(owner, 'Shared');
    const b = (await user()).id;
    const c = (await user()).id;
    await addMember(hid, b);
    await addMember(hid, c);
    return { owner, hid, b, c };
  }

  /**
   * In its own transaction: takes `sqlLock`, holds it until another backend
   * queues on a lock and then for `ms` more, runs `sqlInsert`, commits.
   * `acquired` resolves once `sqlLock` has returned, so the caller can start
   * the competing write knowing the lock is held.
   */
  function holdThen(
    sqlLock: [string, unknown[]],
    sqlInsert: [string, unknown[]],
    ms: number,
  ): { acquired: Promise<void>; done: Promise<void> } {
    let onAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => {
      onAcquired = resolve;
    });
    const done = orm.em.fork().transactional(async (tx) => {
      const conn = tx.getConnection();
      const ctx: unknown = tx.getTransactionContext();
      await conn.execute(sqlLock[0], sqlLock[1], 'all', ctx);
      onAcquired();
      await waitingOn();
      if (ms > 0) {
        await conn.execute('select pg_sleep(?)', [ms / 1000], 'all', ctx);
      }
      await conn.execute(sqlInsert[0], sqlInsert[1], 'all', ctx);
    });
    // A failed lock statement must not leave the caller waiting forever.
    done.catch(onAcquired);
    return { acquired, done };
  }

  /**
   * In its own transaction: takes `sqlLock` and holds it until `release()`.
   * `acquired` resolves once the lock is held.
   */
  function holdUntilReleased(sqlLock: [string, unknown[]]): {
    acquired: Promise<void>;
    release: () => void;
    done: Promise<void>;
  } {
    let onAcquired!: () => void;
    const acquired = new Promise<void>((resolve) => {
      onAcquired = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const done = orm.em.fork().transactional(async (tx) => {
      await tx
        .getConnection()
        .execute(sqlLock[0], sqlLock[1], 'all', tx.getTransactionContext());
      onAcquired();
      await released;
    });
    done.catch(onAcquired);
    return { acquired, release, done };
  }

  /** Polls until `query` returns a row; fails after `timeoutMs`. */
  async function waitFor(
    query: string,
    params: unknown[] = [],
    timeoutMs = 5_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while ((await sql<unknown[]>(query, params)).length === 0) {
      if (Date.now() > deadline) throw new Error(`timed out: ${query}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /**
   * Some backend is queued on a lock (of kind `waitEvent`, if given). Tests
   * run one file at a time, so it is the competitor under test.
   */
  const waitingOn = (waitEvent?: string): Promise<void> =>
    waitFor(
      `select 1 from pg_stat_activity
        where wait_event_type = 'Lock' and (?::text is null or wait_event = ?)`,
      [waitEvent ?? null, waitEvent ?? null],
    );

  /**
   * Deletes `s`'s budget, running `whilePaused` between its two copies: the
   * later member's copy pauses on an advisory lock held here.
   */
  async function deletePausedBetweenCopies(
    s: Shared,
    whilePaused: () => Promise<void>,
  ): Promise<DeleteHouseholdResponseDto> {
    const later = s.b > s.c ? s.b : s.c;
    const key = Math.floor(Math.random() * 1_000_000);
    const fn = `han159_pause_${randomUUID().replace(/-/g, '')}`;
    await sql(
      `create function ${fn}() returns trigger language plpgsql as $$
       begin
         if new.created_by = '${later}' then perform pg_advisory_xact_lock(159, ${String(key)}); end if;
         return new;
       end $$`,
    );
    await sql(
      `create trigger ${fn} before insert on households for each row execute function ${fn}()`,
    );
    try {
      const hold = holdUntilReleased([
        'select pg_advisory_xact_lock(159, ?)',
        [key],
      ]);
      await hold.acquired;
      const pending = service.softDeleteHousehold(s.hid, s.owner);
      pending.catch(() => undefined);
      try {
        await waitingOn('advisory');
        await whilePaused();
      } finally {
        // Dropping the trigger waits for the delete, so it must go on.
        hold.release();
        await hold.done;
        await pending.catch(() => undefined);
      }
      return await pending;
    } finally {
      await sql(`drop trigger ${fn} on households`);
      await sql(`drop function ${fn}()`);
    }
  }

  const rejections = (results: PromiseSettledResult<unknown>[]): unknown[] =>
    results
      .filter((r) => r.status === 'rejected')
      .map((r) => r.reason as unknown);

  /** One count per copy made by a fulfilled delete, in `copies` order. */
  async function perCopy(
    del: PromiseSettledResult<unknown> | undefined,
    query: string,
  ): Promise<number[]> {
    if (del?.status !== 'fulfilled') throw new Error('delete did not fulfil');
    const { copies } = del.value as DeleteHouseholdResponseDto;
    const counts: number[] = [];
    for (const copy of copies) {
      counts.push((await one<{ n: number }>(query, [copy.household_id])).n);
    }
    return counts;
  }

  beforeAll(async () => {
    process.env['FRONTEND_URL'] ??= 'https://app.example.com';
    orm = await MikroORM.init(createMikroOrmConfig());
    service = new HouseholdService(
      orm.em.getRepository(HouseholdMember),
      orm.em,
      { maxActiveInvites: 20, maxHouseholds: 5 },
      new CategoryDefaultsService(orm.em),
    );
  });

  afterAll(async () => {
    await orm.close(true);
  });

  it('no deadlock with a bill edit that adds a market', async () => {
    const s = await shared();
    const bill = await one<{ id: string }>(
      `insert into bills (household_id, amount, bill_date, status, currency)
       values (?, 5, '2026-11-01', 'confirmed', 'EUR') returning id`,
      [s.hid],
    );

    const edit = holdThen(
      ['select 1 from bills where id = ? for update', [bill.id]],
      [
        `insert into markets (household_id, name, city) values (?, 'Fresh', 'Town')`,
        [s.hid],
      ],
      0,
    );
    await edit.acquired;
    const results = await Promise.allSettled([
      edit.done,
      service.softDeleteHousehold(s.hid, s.owner),
    ]);

    expect(rejections(results)).toEqual([]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    // The edit committed before the delete got the bill: every copy has it.
    expect(
      await perCopy(
        results[1],
        `select count(*)::int as n from markets where household_id = ? and name = 'Fresh'`,
      ),
    ).toEqual([1, 1]);
  });

  it('no deadlock with a limit write', async () => {
    const s = await shared();
    const cat = await one<{ id: string }>(
      `insert into categories (household_id, name) values (?, 'Food') returning id`,
      [s.hid],
    );

    const write = holdThen(
      ['select 1 from categories where id = ? for update', [cat.id]],
      [
        `insert into category_limits (household_id, category_id, period_type, amount, currency,
           effective_from, effective_to, created_by_id)
         values (?, ?, 'MONTHLY', 100, 'EUR', '2026-01-01', '2026-02-01', ?)`,
        [s.hid, cat.id, s.owner],
      ],
      0,
    );
    await write.acquired;
    const results = await Promise.allSettled([
      write.done,
      service.softDeleteHousehold(s.hid, s.owner),
    ]);

    expect(rejections(results)).toEqual([]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(
      await perCopy(
        results[1],
        `select count(*)::int as n from category_limits
          where household_id = ? and effective_from = '2026-01-01' and effective_to = '2026-02-01'`,
      ),
    ).toEqual([1, 1]);
  });

  /** A group of `hid`, and the statements a write of its limit makes. */
  async function groupLimitWrite(
    hid: string,
  ): Promise<{ lock: [string, unknown[]]; insert: [string, unknown[]] }> {
    const { id } = await one<{ id: string }>(
      `insert into category_groups (household_id, name) values (?, 'Kitchen') returning id`,
      [hid],
    );
    return {
      lock: ['select 1 from category_groups where id = ? for update', [id]],
      insert: [
        `insert into category_limits (household_id, group_id, period_type, amount, currency, effective_from)
         values (?, ?, 'MONTHLY', 400, 'EUR', '2026-01-01')`,
        [hid, id],
      ],
    };
  }

  const GROUP_LIMITS = `select count(*)::int as n from category_limits where household_id = ? and group_id is not null`;

  it('no deadlock with a group limit write', async () => {
    const s = await shared();
    const { lock, insert } = await groupLimitWrite(s.hid);

    const write = holdThen(lock, insert, 0);
    await write.acquired;
    const results = await Promise.allSettled([
      write.done,
      service.softDeleteHousehold(s.hid, s.owner),
    ]);

    expect(rejections(results)).toEqual([]);
    expect(await perCopy(results[1], GROUP_LIMITS)).toEqual([1, 1]);
  });

  it('a group limit write waits for the copies', async () => {
    const s = await shared();
    const { lock, insert } = await groupLimitWrite(s.hid);

    let write: Promise<void> = Promise.resolve();
    const del = await deletePausedBetweenCopies(s, async () => {
      write = orm.em.fork().transactional(async (tx) => {
        const conn = tx.getConnection();
        const ctx: unknown = tx.getTransactionContext();
        await conn.execute(lock[0], lock[1], 'all', ctx);
        await conn.execute(insert[0], insert[1], 'all', ctx);
      });
      write.catch(() => undefined);
      // The paused delete waits on 'advisory'; this one is the write.
      await waitFor(
        `select 1 from pg_stat_activity
          where wait_event_type = 'Lock' and wait_event <> 'advisory'`,
      );
    });
    await write;

    expect(
      await perCopy({ status: 'fulfilled', value: del }, GROUP_LIMITS),
    ).toEqual([0, 0]);
  });

  it('retries a delete that deadlocks with a multi-bill write', async () => {
    const s = await shared();
    // D sorts before O, so the snapshot locks D and then waits for O, while
    // the writer holds O and then wants D.
    const tail = randomUUID().slice(1);
    const original = `f${tail}`;
    const duplicate = `0${tail}`;
    await sql(
      `insert into bills (id, household_id, amount, bill_date, status, currency)
       values (?, ?, 5, '2026-11-01', 'confirmed', 'EUR')`,
      [original, s.hid],
    );
    await sql(
      `insert into bills (id, household_id, amount, bill_date, status, duplicate_of_id, currency)
       values (?, ?, 5, '2026-11-01', 'duplicate', ?, 'EUR')`,
      [duplicate, s.hid, original],
    );

    const writer = holdThen(
      ['select 1 from bills where id = ? for update', [original]],
      ['select 1 from bills where id = ? for update', [duplicate]],
      0,
    );
    await writer.acquired;
    const [w, del] = await Promise.allSettled([
      writer.done,
      service.softDeleteHousehold(s.hid, s.owner),
    ]);

    if (del.status !== 'fulfilled') throw del.reason;
    expect(del.value.outcome).toBe('copied');
    if (w.status === 'rejected') {
      expect((w.reason as { code?: string }).code).toBe('40P01');
    }
  });

  it('every copy takes the same snapshot of the budget', async () => {
    const s = await shared();
    const addBill = async (market: string): Promise<void> => {
      const mk = await one<{ id: string }>(
        `insert into markets (household_id, name) values (?, ?) returning id`,
        [s.hid, market],
      );
      await sql(
        `insert into bills (household_id, amount, bill_date, status, currency, market_id)
         values (?, 5, '2026-11-01', 'confirmed', 'EUR', ?)`,
        [s.hid, mk.id],
      );
    };
    await addBill('Old');
    // A bill and its market commit between the two copies.
    const del = await deletePausedBetweenCopies(s, () => addBill('New'));

    expect(del.outcome).toBe('copied');
    const tally = async (
      h: string,
    ): Promise<{ bills: number; markets: number; unlinked: number }> =>
      one(
        `select (select count(*)::int from bills where household_id = ?) as bills,
                (select count(*)::int from markets where household_id = ?) as markets,
                (select count(*)::int from bills where household_id = ? and market_id is null) as unlinked`,
        [h, h, h],
      );
    const tallies = await Promise.all(
      del.copies.map((c) => tally(c.household_id)),
    );
    expect(tallies).toEqual([
      { bills: 1, markets: 1, unlinked: 0 },
      { bills: 1, markets: 1, unlinked: 0 },
    ]);
  });

  it('delete races an invite accept', async () => {
    for (let round = 0; round < 5; round++) {
      const s = await shared();
      const d = await user();
      const token = randomBytes(32).toString('hex');
      await sql(
        `insert into household_invites (household_id, invitee_email, invited_by, token_hash, expires_at)
         values (?, ?, ?, ?, now() + interval '1 day')`,
        [
          s.hid,
          d.email,
          s.owner,
          createHash('sha256').update(token).digest('hex'),
        ],
      );

      const [accept, del] = await Promise.allSettled([
        service.acceptInvite(token, {
          id: d.id,
          email: d.email,
          email_verified_at: new Date(),
        }),
        service.softDeleteHousehold(s.hid, s.owner),
      ]);

      if (del.status !== 'fulfilled') throw del.reason;
      expect(del.value.outcome).toBe('copied');
      const copiedFor = del.value.copies.map((x) => x.user_id);
      if (accept.status === 'fulfilled') {
        expect(copiedFor).toEqual([s.b, s.c, d.id].sort());
      } else {
        expect(accept.reason).toBeInstanceOf(GoneException);
        expect(
          (accept.reason as GoneException).getResponse() as object,
        ).toMatchObject({ reason: 'household_deleted' });
        expect(copiedFor).toEqual([s.b, s.c].sort());
      }
    }
  });

  /** Owner (with a spare household) plus one member M (with their own). */
  async function pair(): Promise<{ owner: string; hid: string; m: string }> {
    const owner = (await user()).id;
    await household(owner, 'Spare');
    const hid = await household(owner, 'Shared');
    const m = (await user()).id;
    await household(m, 'Own');
    await addMember(hid, m);
    return { owner, hid, m };
  }

  it('a leave racing a transfer never empties the budget', async () => {
    for (let round = 0; round < 5; round++) {
      const p = await pair();
      // Holding M's household-count lock lets the leave start before the
      // transfer commits and reach the member rows after it.
      const hold = holdThen(
        [
          `select pg_advisory_xact_lock(hashtext('household-count:' || ?))`,
          [p.m],
        ],
        ['select 1', []],
        300,
      );
      await hold.acquired;
      await Promise.allSettled([
        hold.done,
        RequestContext.create(orm.em, () =>
          service.removeMember(p.hid, p.m, p.m),
        ),
        service.softDeleteHousehold(p.hid, p.owner),
      ]);

      const live = await sql<unknown[]>(
        'select 1 from households where id = ? and deleted_at is null',
        [p.hid],
      );
      if (live.length === 0) continue;
      const roles = await sql<{ role: string }[]>(
        'select role from household_members where household_id = ?',
        [p.hid],
      );
      expect(roles.length).toBeGreaterThanOrEqual(1);
      expect(roles.filter((r) => r.role === 'owner')).toHaveLength(1);
    }
  });

  it('a remove or leave that waited out a copied delete finds no budget', async () => {
    for (const by of ['owner', 'self'] as const) {
      // M has no budget of their own: before the fix, a remove after the
      // delete saw M's copy as their only budget and added a "Personal" one.
      const s = await shared();
      const m = s.b;
      const requester = by === 'owner' ? s.owner : m;
      const hold = holdUntilReleased([
        `select pg_advisory_xact_lock(hashtext('household-count:' || ?))`,
        [m],
      ]);
      await hold.acquired;
      const remove = RequestContext.create(orm.em, () =>
        service.removeMember(s.hid, requester, m),
      );
      remove.catch(() => undefined);
      await waitingOn('advisory');

      const del = await service.softDeleteHousehold(s.hid, s.owner);
      expect(del.outcome).toBe('copied');
      hold.release();
      await hold.done;

      await expect(remove).rejects.toBeInstanceOf(NotFoundException);
      const mine = await sql<{ id: string }[]>(
        `select h.id from households h join household_members hm on hm.household_id = h.id
          where hm.user_id = ? and h.deleted_at is null`,
        [m],
      );
      expect(mine.map((h) => h.id)).toEqual(
        del.copies.filter((c) => c.user_id === m).map((c) => c.household_id),
      );
    }
  });

  it('the former owner cannot invite after a transfer', async () => {
    const p = await pair();
    const del = await service.softDeleteHousehold(p.hid, p.owner);
    expect(del.outcome).toBe('transferred');

    await expect(
      service.createInvite(
        p.hid,
        { id: p.owner, email_verified_at: new Date() },
        { email: `late-${randomUUID()}@example.com` },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    const pending = await one<{ n: number }>(
      `select count(*)::int as n from household_invites where household_id = ? and status = 'pending'`,
      [p.hid],
    );
    expect(pending.n).toBe(0);
  });

  it('transfer races an invite accept without deadlock', async () => {
    for (let round = 0; round < 5; round++) {
      const p = await pair();
      const d = await user();
      const token = randomBytes(32).toString('hex');
      await sql(
        `insert into household_invites (household_id, invitee_email, invited_by, token_hash, expires_at)
         values (?, ?, ?, ?, now() + interval '1 day')`,
        [
          p.hid,
          d.email,
          p.owner,
          createHash('sha256').update(token).digest('hex'),
        ],
      );

      const [accept, del] = await Promise.allSettled([
        service.acceptInvite(token, {
          id: d.id,
          email: d.email,
          email_verified_at: new Date(),
        }),
        service.softDeleteHousehold(p.hid, p.owner),
      ]);

      for (const r of [accept, del]) {
        if (r.status === 'rejected') {
          expect((r.reason as { code?: string }).code).not.toBe('40P01');
        }
      }
      if (del.status !== 'fulfilled') throw del.reason;
      if (accept.status === 'fulfilled') {
        expect(del.value.outcome).toBe('copied');
        expect(del.value.copies.map((x) => x.user_id)).toEqual(
          [p.m, d.id].sort(),
        );
      } else {
        expect(accept.reason).toBeInstanceOf(GoneException);
        expect(del.value.outcome).toBe('transferred');
      }
    }
  });

  it('rolls back every copy on failure', async () => {
    const s = await shared();
    // The later member fails, so the earlier copy is already inserted.
    const later = s.b > s.c ? s.b : s.c;
    const fn = `han159_fail_${randomUUID().replace(/-/g, '')}`;
    await sql(
      `create function ${fn}() returns trigger language plpgsql as $$
       begin
         if new.created_by = '${later}' then raise exception 'copy failed'; end if;
         return new;
       end $$`,
    );
    await sql(
      `create trigger ${fn} before insert on households for each row execute function ${fn}()`,
    );
    try {
      await expect(service.softDeleteHousehold(s.hid, s.owner)).rejects.toThrow(
        'copy failed',
      );
    } finally {
      await sql(`drop trigger ${fn} on households`);
      await sql(`drop function ${fn}()`);
    }

    const source = await one<{ deleted_at: Date | null }>(
      'select deleted_at from households where id = ?',
      [s.hid],
    );
    expect(source.deleted_at).toBeNull();
    const members = await sql<{ user_id: string }[]>(
      'select user_id from household_members where household_id = ? order by user_id',
      [s.hid],
    );
    expect(members.map((m) => m.user_id)).toEqual([s.owner, s.b, s.c].sort());
    const created = await one<{ n: number }>(
      'select count(*)::int as n from households where created_by in (?, ?)',
      [s.b, s.c],
    );
    expect(created.n).toBe(0);
  });
});
