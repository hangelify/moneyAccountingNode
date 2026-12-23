import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import type { EntityManager } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../src/mikro-orm.config';

jest.setTimeout(30_000);

// HAN-269: every write to a household's budget data grows its revision by one
// per transaction, whatever path wrote it; reads and other households do not.
describe('budget revision (PostgreSQL)', () => {
  let orm: MikroORM;

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
    em: EntityManager = orm.em,
  ): Promise<T> =>
    em
      .getConnection()
      .execute(query, params, 'all', em.getTransactionContext()) as Promise<T>;

  interface Budget {
    id: string;
    user: string;
    group: string;
    category: string;
    subCategory: string;
    bill: string;
    otherBill: string;
  }

  async function budget(): Promise<Budget> {
    const user = randomUUID();
    await sql(
      `insert into users (id, first_name, email, password, currency) values (?, 'Rev', ?, 'x', 'EUR')`,
      [user, `rev-${user}@example.com`],
    );
    const id = randomUUID();
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'Home', ?, 'EUR')`,
      [id, user],
    );
    await sql(
      `insert into household_members (household_id, user_id, role) values (?, ?, 'owner')`,
      [id, user],
    );
    const group = randomUUID();
    await sql(
      `insert into category_groups (id, household_id, name) values (?, ?, 'Food')`,
      [group, id],
    );
    const category = randomUUID();
    await sql(
      `insert into categories (id, household_id, name, group_id) values (?, ?, 'Groceries', ?)`,
      [category, id, group],
    );
    const subCategory = randomUUID();
    await sql(
      `insert into sub_categories (id, category_id, name) values (?, ?, 'Milk')`,
      [subCategory, category],
    );
    // bill_duplicate_dismissals keeps the smaller id first.
    const [x, y] = [randomUUID(), randomUUID()];
    const [bill, otherBill] = x < y ? [x, y] : [y, x];
    for (const b of [bill, otherBill]) {
      await sql(
        `insert into bills (id, household_id, amount, bill_date) values (?, ?, 10, '2026-12-01')`,
        [b, id],
      );
    }
    await sql(
      `insert into bill_sub_categories (bill_id, amount, raw_name, sub_category_id) values (?, 10, 'Milk', ?)`,
      [bill, subCategory],
    );
    return {
      id,
      user,
      group,
      category,
      subCategory,
      bill,
      otherBill,
    };
  }

  async function revision(hid: string): Promise<number> {
    const rows = await sql<{ r: number }[]>(
      `select coalesce((select revision::int from household_revisions where household_id = ?), 0) as r`,
      [hid],
    );
    return rows[0]?.r ?? Number.NaN;
  }

  /** How much `action` grew the revisions of `a` and `b`. */
  async function delta(
    a: Budget,
    b: Budget,
    action: () => Promise<unknown>,
  ): Promise<[number, number]> {
    const [a0, b0] = [await revision(a.id), await revision(b.id)];
    await action();
    return [(await revision(a.id)) - a0, (await revision(b.id)) - b0];
  }

  let a: Budget;
  let b: Budget;

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
  });

  afterAll(async () => {
    await orm.close(true);
  });

  beforeEach(async () => {
    a = await budget();
    b = await budget();
  });

  /** Insert, update and delete of one row of a table that has household_id. */
  const direct: Record<
    string,
    (h: Budget) => { insert: [string, unknown[]]; table: string }
  > = {
    categories: (h) => ({
      table: 'categories',
      insert: [
        `insert into categories (id, household_id, name) values (?, ?, 'Fun')`,
        [randomUUID(), h.id],
      ],
    }),
    category_groups: (h) => ({
      table: 'category_groups',
      insert: [
        `insert into category_groups (id, household_id, name) values (?, ?, 'Fun')`,
        [randomUUID(), h.id],
      ],
    }),
    category_limits: (h) => ({
      table: 'category_limits',
      insert: [
        `insert into category_limits (id, household_id, category_id, period_type, amount, currency, effective_from) values (?, ?, ?, 'MONTHLY', 400, 'EUR', '2026-12-01')`,
        [randomUUID(), h.id, h.category],
      ],
    }),
    category_limit_carry_stops: (h) => ({
      table: 'category_limit_carry_stops',
      insert: [
        `insert into category_limit_carry_stops (id, household_id, group_id, period_type, period_start) values (?, ?, ?, 'MONTHLY', '2026-12-01')`,
        [randomUUID(), h.id, h.group],
      ],
    }),
    markets: (h) => ({
      table: 'markets',
      insert: [
        `insert into markets (id, household_id, name) values (?, ?, 'Shop')`,
        [randomUUID(), h.id],
      ],
    }),
    bills: (h) => ({
      table: 'bills',
      insert: [
        `insert into bills (id, household_id, amount, bill_date) values (?, ?, 5, '2026-12-02')`,
        [randomUUID(), h.id],
      ],
    }),
    bill_duplicate_dismissals: (h) => ({
      table: 'bill_duplicate_dismissals',
      insert: [
        `insert into bill_duplicate_dismissals (id, household_id, bill_id, other_bill_id) values (?, ?, ?, ?)`,
        [randomUUID(), h.id, h.bill, h.otherBill],
      ],
    }),
  };

  describe.each(Object.entries(direct))('%s', (_name, make) => {
    it('grows its own household on insert, update and delete', async () => {
      const { table, insert } = make(a);
      const id = insert[1][0] as string;

      expect(await delta(a, b, () => sql(insert[0], insert[1]))).toEqual([
        1, 0,
      ]);
      expect(
        await delta(a, b, () =>
          sql(
            `update "${table}" set household_id = household_id where id = ?`,
            [id],
          ),
        ),
      ).toEqual([1, 0]);
      expect(
        await delta(a, b, () =>
          sql(`delete from "${table}" where id = ?`, [id]),
        ),
      ).toEqual([1, 0]);
    });
  });

  it('grows on joining and leaving the household', async () => {
    expect(
      await delta(a, b, () =>
        sql(
          `insert into household_members (household_id, user_id, role) values (?, ?, 'member')`,
          [a.id, b.user],
        ),
      ),
    ).toEqual([1, 0]);
    expect(
      await delta(a, b, () =>
        sql(
          `delete from household_members where household_id = ? and user_id = ?`,
          [a.id, b.user],
        ),
      ),
    ).toEqual([1, 0]);
  });

  it('grows the household of a sub-category through its category', async () => {
    const id = randomUUID();
    expect(
      await delta(a, b, () =>
        sql(
          `insert into sub_categories (id, category_id, name) values (?, ?, 'Bread')`,
          [id, a.category],
        ),
      ),
    ).toEqual([1, 0]);
    expect(
      await delta(a, b, () =>
        sql(`update sub_categories set name = 'Rye' where id = ?`, [id]),
      ),
    ).toEqual([1, 0]);
    expect(
      await delta(a, b, () =>
        sql(`delete from sub_categories where id = ?`, [id]),
      ),
    ).toEqual([1, 0]);
  });

  it('grows the household of a bill line through its bill', async () => {
    const id = randomUUID();
    expect(
      await delta(a, b, () =>
        sql(
          `insert into bill_sub_categories (id, bill_id, amount, raw_name) values (?, ?, 3, 'Eggs')`,
          [id, a.bill],
        ),
      ),
    ).toEqual([1, 0]);
    expect(
      await delta(a, b, () =>
        sql(`update bill_sub_categories set amount = 4 where id = ?`, [id]),
      ),
    ).toEqual([1, 0]);
    expect(
      await delta(a, b, () =>
        sql(`delete from bill_sub_categories where id = ?`, [id]),
      ),
    ).toEqual([1, 0]);
  });

  it('grows both households when a bill moves between them', async () => {
    expect(
      await delta(a, b, () =>
        sql(`update bills set household_id = ? where id = ?`, [
          b.id,
          a.otherBill,
        ]),
      ),
    ).toEqual([1, 1]);
  });

  it('gives one step for many writes in one transaction', async () => {
    expect(
      await delta(a, b, () =>
        orm.em.transactional(async (em) => {
          for (const n of ['X', 'Y', 'Z']) {
            await sql(
              `insert into categories (household_id, name) values (?, ?)`,
              [a.id, n],
              em,
            );
          }
          await sql(
            `update category_groups set name = 'Meals' where id = ?`,
            [a.group],
            em,
          );
          await sql(
            `insert into bill_sub_categories (bill_id, amount, raw_name) values (?, 1, 'Salt')`,
            [a.bill],
            em,
          );
        }),
      ),
    ).toEqual([1, 0]);
  });

  it('gives a step per transaction', async () => {
    expect(
      await delta(a, b, async () => {
        await sql(`insert into markets (household_id, name) values (?, 'M1')`, [
          a.id,
        ]);
        await sql(`insert into markets (household_id, name) values (?, 'M2')`, [
          a.id,
        ]);
      }),
    ).toEqual([2, 0]);
  });

  it('gives one step when a bill is deleted with its lines', async () => {
    expect(
      await delta(a, b, () => sql(`delete from bills where id = ?`, [a.bill])),
    ).toEqual([1, 0]);
  });

  it('does not grow when the transaction rolls back', async () => {
    expect(
      await delta(a, b, () =>
        orm.em
          .transactional(async (em) => {
            await sql(
              `insert into markets (household_id, name) values (?, 'Gone')`,
              [a.id],
              em,
            );
            throw new Error('rollback');
          })
          .catch(() => undefined),
      ),
    ).toEqual([0, 0]);
  });

  it('grows when the household itself changes, once per transaction', async () => {
    expect(
      await delta(a, b, () =>
        sql(`update households set name = 'Flat' where id = ?`, [a.id]),
      ),
    ).toEqual([1, 0]);
    expect(
      await delta(a, b, () =>
        orm.em.transactional(async (em) => {
          await sql(
            `update households set name = 'House' where id = ?`,
            [a.id],
            em,
          );
          await sql(
            `insert into markets (household_id, name) values (?, 'M3')`,
            [a.id],
            em,
          );
        }),
      ),
    ).toEqual([1, 0]);
  });

  it('does not grow on invites, photo batches or reads', async () => {
    expect(
      await delta(a, b, async () => {
        await sql(
          `insert into household_invites (household_id, invitee_email, invited_by, token_hash, expires_at) values (?, 'x@example.com', ?, ?, now() + interval '1 day')`,
          [a.id, a.user, randomUUID()],
        );
        await sql(
          `insert into bill_batches (household_id, total) values (?, 1)`,
          [a.id],
        );
        await sql(`select * from categories where household_id = ?`, [a.id]);
        await sql(`select * from households where id = ?`, [a.id]);
      }),
    ).toEqual([0, 0]);
  });

  /**
   * Runs `first` in a transaction that waits after its writes until `second`
   * (another transaction) has taken its locks and is waiting for `first`;
   * then lets `first` commit. Both must finish: the commit-time bump must not
   * wait for a lock `second` holds.
   */
  async function interleave(
    first: (em: EntityManager) => Promise<unknown>,
    second: (em: EntityManager) => Promise<unknown>,
  ): Promise<void> {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let wrote!: () => void;
    const ready = new Promise<void>((resolve) => (wrote = resolve));
    const one = orm.em.fork().transactional(async (em) => {
      await first(em);
      wrote();
      await held;
    });
    await ready;
    const two = orm.em.fork().transactional(second);
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await Promise.all([one, two]);
  }

  it('does not deadlock with a join that holds the household FOR SHARE', async () => {
    // As accepting an invite does while another accept inserts the member.
    const member = (em: EntityManager): Promise<unknown> =>
      sql(
        `insert into household_members (household_id, user_id, role) values (?, ?, 'member') on conflict do nothing`,
        [a.id, b.user],
        em,
      );
    await expect(
      interleave(member, async (em) => {
        await sql(
          `select 1 from households where id = ? for share`,
          [a.id],
          em,
        );
        await member(em);
      }),
    ).resolves.toBeUndefined();
  });

  it('does not deadlock with a delete that holds the household FOR NO KEY UPDATE', async () => {
    // As deleting a shared household does before it copies the bills.
    await expect(
      interleave(
        (em) => sql(`update bills set amount = 11 where id = ?`, [a.bill], em),
        async (em) => {
          await sql(
            `select 1 from households where id = ? for no key update`,
            [a.id],
            em,
          );
          await sql(
            `select 1 from bills where household_id = ? order by id for share`,
            [a.id],
            em,
          );
        },
      ),
    ).resolves.toBeUndefined();
  });
});
