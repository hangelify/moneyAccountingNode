import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { GoneException } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { HouseholdMember } from '../../entities/household-member.entity';
import { CategoryDefaultsService } from '../category';
import { HouseholdService } from './household.service';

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

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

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
   * In its own transaction: takes `sqlLock`, holds it for `ms`, runs
   * `sqlInsert`, commits.
   */
  function holdThen(
    sqlLock: [string, unknown[]],
    sqlInsert: [string, unknown[]],
    ms: number,
  ): Promise<void> {
    return orm.em.fork().transactional(async (tx) => {
      const conn = tx.getConnection();
      const ctx: unknown = tx.getTransactionContext();
      await conn.execute(sqlLock[0], sqlLock[1], 'all', ctx);
      await conn.execute('select pg_sleep(?)', [ms / 1000], 'all', ctx);
      await conn.execute(sqlInsert[0], sqlInsert[1], 'all', ctx);
    });
  }

  const rejections = (results: PromiseSettledResult<unknown>[]): unknown[] =>
    results
      .filter((r) => r.status === 'rejected')
      .map((r) => r.reason as unknown);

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
      300,
    );
    await sleep(100);
    const results = await Promise.allSettled([
      edit,
      service.softDeleteHousehold(s.hid, s.owner),
    ]);

    expect(rejections(results)).toEqual([]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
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
      300,
    );
    await sleep(100);
    const results = await Promise.allSettled([
      write,
      service.softDeleteHousehold(s.hid, s.owner),
    ]);

    expect(rejections(results)).toEqual([]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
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
