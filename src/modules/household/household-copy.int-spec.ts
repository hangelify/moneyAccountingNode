import { createHash, randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Currency } from '../../types/currency.enum';
import { BankTransactionDedupService } from '../bank-import';
import { COPIED_COLUMNS, type CopiedTable } from './household-copy-columns';
import { buildCopyMaps, copyHouseholdForMember } from './household-copy';

jest.setTimeout(30_000);

// HAN-159: deleting a shared budget gives each other member a full copy.
describe('copyHouseholdForMember (PostgreSQL)', () => {
  let orm: MikroORM;

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T> => orm.em.getConnection().execute(query, params) as Promise<T>;

  async function one<T>(query: string, params: unknown[] = []): Promise<T> {
    const rows = await sql<T[]>(query, params);
    const row = rows[0];
    if (row === undefined) throw new Error(`no row: ${query}`);
    return row;
  }

  async function user(): Promise<string> {
    const id = randomUUID();
    await sql(
      `insert into users (id, first_name, email, password, currency) values (?, 'Copy', ?, 'x', 'EUR')`,
      [id, `copy-${id}@example.com`],
    );
    return id;
  }

  async function household(ownerId: string, name = 'Shared'): Promise<string> {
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

  async function member(
    householdId: string,
    displayName: string | null,
  ): Promise<string> {
    const id = await user();
    await sql(
      `insert into household_members (household_id, user_id, role, display_name) values (?, ?, 'member', ?)`,
      [householdId, id, displayName],
    );
    return id;
  }

  const insertId = async (query: string, params: unknown[]): Promise<string> =>
    (await one<{ id: string }>(`${query} returning id`, params)).id;

  const category = (
    h: string,
    name: string,
    deleted = false,
  ): Promise<string> =>
    insertId(
      `insert into categories (household_id, name, deleted_at) values (?, ?, ${deleted ? 'now()' : 'null'})`,
      [h, name],
    );
  const subCategory = (
    c: string,
    name: string,
    deleted = false,
  ): Promise<string> =>
    insertId(
      `insert into sub_categories (category_id, name, deleted_at) values (?, ?, ${deleted ? 'now()' : 'null'})`,
      [c, name],
    );
  const market = (h: string, name: string, deleted = false): Promise<string> =>
    insertId(
      `insert into markets (household_id, name, city, deleted_at) values (?, ?, 'Town', ${deleted ? 'now()' : 'null'})`,
      [h, name],
    );

  interface Bill {
    status?: string;
    market?: string | null;
    duplicateOf?: string;
    aiRequest?: string;
    sha?: string;
    parseError?: string;
    deleted?: boolean;
    by?: string;
  }

  const bill = (h: string, b: Bill = {}): Promise<string> =>
    insertId(
      `insert into bills (household_id, amount, bill_date, status, market_id, duplicate_of_id,
         ai_request_id, image_sha256, parse_error_code, parse_error_message, deleted_at,
         created_by_user_id, currency, purchase_time, source)
       values (?, 17, '2026-11-20', ?, ?, ?, ?, ?, ?, ?, ${b.deleted === true ? 'now()' : 'null'},
         ?, 'EUR', '12:34:56', 'photo')`,
      [
        h,
        b.status ?? 'confirmed',
        b.market ?? null,
        b.duplicateOf ?? null,
        b.aiRequest ?? null,
        b.sha ?? null,
        b.parseError ?? null,
        b.parseError === undefined ? null : 'boom',
        b.by ?? null,
      ],
    );

  const line = (
    billId: string,
    amount: number,
    categoryId: string | null,
    subId: string | null,
  ): Promise<unknown> =>
    sql(
      `insert into bill_sub_categories (bill_id, amount, raw_name, category_id, sub_category_id)
       values (?, ?, 'item', ?, ?)`,
      [billId, amount, categoryId, subId],
    );

  const randomSha = (): string =>
    createHash('sha256').update(randomUUID()).digest('hex');

  /** An imported bank statement; `bankRow` adds its rows. */
  const bankImport = (
    h: string,
    status: string,
    by: string | null = null,
  ): Promise<string> =>
    insertId(
      `insert into bank_imports (household_id, bank, format, file_sha256, status, error_code,
         created_by_user_id, created_at, confirmed_at)
       values (?, 'maib', 'pdf', ?, ?, ?, ?, '2026-12-01T09:00:00Z', ?)`,
      [
        h,
        randomSha(),
        status,
        status === 'failed' ? 'parse_failed' : null,
        by,
        status === 'confirmed' ? '2026-12-01T10:00:00Z' : null,
      ],
    );

  interface BankRow {
    status?: string;
    type?: string;
    merchant?: string;
    bill?: string;
    duplicateOf?: string;
    fingerprint?: string;
  }

  const bankRow = (
    importId: string,
    h: string,
    rowIndex: number,
    r: BankRow = {},
  ): Promise<string> =>
    insertId(
      `insert into bank_transactions (import_id, household_id, row_index, status, type,
         raw_merchant, bill_id, duplicate_of_id, fingerprint, amount, currency,
         operation_date, account_mask, raw_description, balance_after)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, -10, 'MDL', '2026-11-20', '1234', 'private text', 99)`,
      [
        importId,
        h,
        rowIndex,
        r.status ?? 'new',
        r.type ?? 'expense',
        r.merchant ?? 'LINELLA 222',
        r.bill ?? null,
        r.duplicateOf ?? null,
        r.fingerprint ?? randomSha(),
      ],
    );

  interface Rich {
    h: string;
    a: string;
    b: string;
    food: string;
    home: string;
    old: string;
    fruit: string;
    gone: string;
    shop: string;
    closed: string;
    ai: string;
    c1: string;
    c2: string;
    d1: string;
    dr: string;
    f1: string;
    x: string;
    statement: string;
  }

  async function seedRichHousehold(): Promise<Rich> {
    const a = await user();
    const h = await household(a);
    const b = await member(h, 'Mine');
    const food = await category(h, 'Food');
    const home = await category(h, 'Home');
    const old = await category(h, 'Old', true);
    const fruit = await subCategory(food, 'Fruit');
    const gone = await subCategory(food, 'Gone', true);
    const shop = await market(h, 'Shop');
    const closed = await market(h, 'Closed', true);
    const ai = await insertId(
      `insert into ai_requests (task_name, user_id, status, required_capabilities, image_s3_keys, household_id)
       values ('bill', ?, 'SUCCESS', '[]'::jsonb, ?::jsonb, ?)`,
      [a, JSON.stringify(['k/1.jpg']), h],
    );
    const c1 = await bill(h, { market: shop, by: a });
    await line(c1, 10, food, fruit);
    await line(c1, 5, food, gone);
    await line(c1, 2, null, null);
    const c2 = await bill(h, { market: closed, by: b });
    await line(c2, 17, old, null);
    const d1 = await bill(h, { status: 'duplicate', duplicateOf: c1 });
    const dr = await bill(h, { status: 'draft', aiRequest: ai, sha: 'abc' });
    const f1 = await bill(h, { status: 'failed', parseError: 'ai_failed' });
    const x = await bill(h, { deleted: true });
    await line(x, 3, home, null);
    const [lo, hi] = c1 < c2 ? [c1, c2] : [c2, c1];
    await sql(
      `insert into bill_duplicate_dismissals (household_id, bill_id, other_bill_id, dismissed_by_user_id)
       values (?, ?, ?, ?)`,
      [h, lo, hi, a],
    );
    await sql(
      `insert into category_limits (household_id, category_id, period_type, amount, currency,
         effective_from, effective_to, created_by_id)
       values (?, ?, 'MONTHLY', 100, 'EUR', '2026-01-01', '2026-06-01', ?),
              (?, ?, 'MONTHLY', 150, 'EUR', '2026-06-01', null, ?)`,
      [h, food, a, h, food, a],
    );
    await sql(
      `insert into category_limit_carry_stops (household_id, category_id, period_type, period_start, created_by_id)
       values (?, ?, 'MONTHLY', '2026-10-01', ?)`,
      [h, food, a],
    );
    // A live group and a deleted one of the same name; Home is in none.
    const kitchen = await insertId(
      `insert into category_groups (household_id, name, sort_order, template_key)
       values (?, 'Kitchen', 2, 'groceries')`,
      [h],
    );
    const kitchenOld = await insertId(
      `insert into category_groups (household_id, name, sort_order, deleted_at)
       values (?, 'Kitchen', 1, now())`,
      [h],
    );
    await sql(`update categories set group_id = ? where id in (?, ?)`, [
      kitchen,
      food,
      old,
    ]);
    await sql(
      `insert into category_limits (household_id, group_id, period_type, amount, currency,
         effective_from, effective_to, created_by_id)
       values (?, ?, 'MONTHLY', 400, 'EUR', '2026-01-01', '2026-06-01', ?),
              (?, ?, 'MONTHLY', 450, 'EUR', '2026-06-01', null, ?),
              (?, ?, 'MONTHLY', 50, 'EUR', '2026-01-01', '2026-02-01', ?)`,
      [h, kitchen, a, h, kitchen, a, h, kitchenOld, a],
    );
    await sql(
      `insert into category_limit_carry_stops (household_id, group_id, period_type, period_start, created_by_id)
       values (?, ?, 'MONTHLY', '2026-09-01', ?)`,
      [h, kitchen, a],
    );
    const statement = await seedStatements(h, a, { c1, c2, x });
    return {
      h,
      a,
      b,
      food,
      home,
      old,
      fruit,
      gone,
      shop,
      closed,
      ai,
      c1,
      c2,
      d1,
      dr,
      f1,
      x,
      statement,
    };
  }

  /**
   * Two confirmed statements and one in each other status; returns the first.
   * Its rows 2 and 3 hold bills that no copy has: one was moved to another
   * budget, one is deleted.
   */
  async function seedStatements(
    h: string,
    by: string,
    bills: { c1: string; c2: string; x: string },
  ): Promise<string> {
    const moved = await bill(await household(by, 'Other'));
    const first = await bankImport(h, 'confirmed', by);
    const original = await bankRow(first, h, 0, {
      status: 'created',
      bill: bills.c1,
    });
    await bankRow(first, h, 1, { status: 'linked', bill: bills.c2 });
    await bankRow(first, h, 2, { status: 'created', bill: moved });
    await bankRow(first, h, 3, { status: 'linked', bill: bills.x });
    await bankRow(first, h, 4, {
      status: 'skipped',
      type: 'transfer',
      merchant: 'A2A ION POPESCU',
    });
    await bankRow(first, h, 5, { status: 'skipped_by_user' });

    for (const status of ['processing', 'cancelled', 'failed']) {
      await bankRow(await bankImport(h, status), h, 0);
    }
    const pending = await bankRow(await bankImport(h, 'pending'), h, 0);
    const second = await bankImport(h, 'confirmed');
    await bankRow(second, h, 0, {
      status: 'already_imported',
      duplicateOf: original,
    });
    await bankRow(second, h, 1, {
      status: 'already_imported',
      duplicateOf: pending,
    });
    return first;
  }

  function copy(
    source: string,
    memberId: string,
    displayName: string | null,
    name = 'Shared',
  ): Promise<string> {
    return orm.em.fork().transactional(async (tx) =>
      copyHouseholdForMember(
        tx,
        await buildCopyMaps(tx, {
          id: source,
          name,
          currency: Currency.EUR,
        }),
        { user_id: memberId, display_name: displayName },
      ),
    );
  }

  /** Rows of every copied table that belong to household `h`. */
  async function counts(h: string): Promise<Record<CopiedTable, number>> {
    const r = await one<Record<CopiedTable, number>>(
      `select
         (select count(*)::int from category_groups where household_id = ?) as category_groups,
         (select count(*)::int from categories where household_id = ?) as categories,
         (select count(*)::int from sub_categories s join categories c on c.id = s.category_id
           where c.household_id = ?) as sub_categories,
         (select count(*)::int from markets where household_id = ?) as markets,
         (select count(*)::int from market_names where household_id = ?) as market_names,
         (select count(*)::int from bills where household_id = ?) as bills,
         (select count(*)::int from bill_sub_categories l join bills b on b.id = l.bill_id
           where b.household_id = ?) as bill_sub_categories,
         (select count(*)::int from bill_duplicate_dismissals where household_id = ?) as bill_duplicate_dismissals,
         (select count(*)::int from category_limits where household_id = ?) as category_limits,
         (select count(*)::int from category_limit_carry_stops where household_id = ?) as category_limit_carry_stops,
         (select count(*)::int from bank_imports where household_id = ?) as bank_imports,
         (select count(*)::int from bank_transactions where household_id = ?) as bank_transactions`,
      [h, h, h, h, h, h, h, h, h, h, h, h],
    );
    return r;
  }

  /** Ids of every copied table's rows that belong to household `h`. */
  async function ids(h: string): Promise<string[]> {
    const rows = await sql<{ id: string }[]>(
      `select id from category_groups where household_id = ?
       union all select id from categories where household_id = ?
       union all select s.id from sub_categories s join categories c on c.id = s.category_id where c.household_id = ?
       union all select id from markets where household_id = ?
       union all select id from market_names where household_id = ?
       union all select id from bills where household_id = ?
       union all select l.id from bill_sub_categories l join bills b on b.id = l.bill_id where b.household_id = ?
       union all select id from bill_duplicate_dismissals where household_id = ?
       union all select id from category_limits where household_id = ?
       union all select id from category_limit_carry_stops where household_id = ?
       union all select id from bank_imports where household_id = ?
       union all select id from bank_transactions where household_id = ?`,
      [h, h, h, h, h, h, h, h, h, h, h, h],
    );
    return rows.map((r) => r.id);
  }

  /** Copied row id by a natural key inside the copy. */
  const idBy = async (query: string, params: unknown[]): Promise<string> =>
    (await one<{ id: string }>(query, params)).id;

  const richCounts: Record<CopiedTable, number> = {
    category_groups: 2,
    categories: 3,
    sub_categories: 2,
    markets: 2,
    market_names: 0,
    bills: 5,
    bill_sub_categories: 4,
    bill_duplicate_dismissals: 1,
    category_limits: 5,
    category_limit_carry_stops: 2,
    bank_imports: 2,
    bank_transactions: 8,
  };

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
  });

  afterAll(async () => {
    await orm.close(true);
  });

  it('COPIED_COLUMNS matches the schema', async () => {
    for (const [table, columns] of Object.entries(COPIED_COLUMNS)) {
      const rows = await sql<{ column_name: string }[]>(
        `select column_name from information_schema.columns
          where table_schema = current_schema() and table_name = ?`,
        [table],
      );
      const actual = rows.map((r) => r.column_name).sort();
      const listed = [...columns].sort();
      if (JSON.stringify(actual) !== JSON.stringify(listed)) {
        throw new Error(
          `${table}: schema columns ${JSON.stringify(actual)} differ from COPIED_COLUMNS ${JSON.stringify(listed)}; update household-copy-columns.ts`,
        );
      }
    }
  });

  it('copies every row 1:1 with new ids', async () => {
    const s = await seedRichHousehold();
    const before = await counts(s.h);

    const copyId = await copy(s.h, s.b, 'Mine');

    expect(await counts(copyId)).toEqual(richCounts);
    expect(await counts(s.h)).toEqual(before);
    const sourceIds = new Set(await ids(s.h));
    sourceIds.add(s.x);
    for (const id of await ids(copyId)) expect(sourceIds.has(id)).toBe(false);

    const h = await one<{
      name: string;
      currency: string;
      created_by: string;
      copied_from_id: string | null;
    }>(
      `select name, currency, created_by, copied_from_id from households where id = ?`,
      [copyId],
    );
    expect(h).toEqual({
      name: 'Mine',
      currency: 'EUR',
      created_by: s.b,
      copied_from_id: s.h,
    });
    const members = await sql<
      { user_id: string; role: string; display_name: string | null }[]
    >(
      `select user_id, role, display_name from household_members where household_id = ?`,
      [copyId],
    );
    expect(members).toEqual([
      { user_id: s.b, role: 'owner', display_name: null },
    ]);
  });

  /** A rich household's live and deleted group: both are named Kitchen. */
  async function kitchens(
    h: string,
  ): Promise<{ live: string; deleted: string }> {
    const byState = (state: string): Promise<string> =>
      idBy(
        `select id from category_groups where household_id = ? and deleted_at ${state}`,
        [h],
      );
    return {
      live: await byState('is null'),
      deleted: await byState('is not null'),
    };
  }

  it('copies groups with their categories', async () => {
    const s = await seedRichHousehold();

    const c = await copy(s.h, s.b, 'Mine');

    expect(
      await sql(
        `select name, sort_order::int as sort_order, template_key, deleted_at is not null as deleted
           from category_groups where household_id = ? order by category_groups.sort_order`,
        [c],
      ),
    ).toEqual([
      { name: 'Kitchen', sort_order: 1, template_key: null, deleted: true },
      {
        name: 'Kitchen',
        sort_order: 2,
        template_key: 'groceries',
        deleted: false,
      },
    ]);
    const { live } = await kitchens(c);
    expect(
      await sql(
        `select name, group_id from categories where household_id = ? order by name`,
        [c],
      ),
    ).toEqual([
      { name: 'Food', group_id: live },
      { name: 'Home', group_id: null },
      { name: 'Old', group_id: live },
    ]);
  });

  it('copies manual groups of lines', async () => {
    const s = await seedRichHousehold();
    const source = await kitchens(s.h);
    await sql(
      `insert into bill_sub_categories (bill_id, amount, raw_name, category_id, group_id)
       values (?, 4, 'item', null, ?), (?, 3, 'item', ?, ?)`,
      [s.c2, source.live, s.c2, s.food, source.deleted],
    );

    const c = await copy(s.h, s.b, 'Mine');

    const { live, deleted } = await kitchens(c);
    expect(
      await sql(
        `select l.amount::int as amount, cat.name as category, cat.household_id, l.group_id
           from bill_sub_categories l
           join bills b on b.id = l.bill_id
           join markets m on m.id = b.market_id
           left join categories cat on cat.id = l.category_id
          where b.household_id = ? and m.name = 'Closed'
          order by l.amount`,
        [c],
      ),
    ).toEqual([
      { amount: 3, category: 'Food', household_id: c, group_id: deleted },
      { amount: 4, category: null, household_id: null, group_id: live },
      { amount: 17, category: 'Old', household_id: c, group_id: null },
    ]);
  });

  it('copies the order of lines', async () => {
    const s = await seedRichHousehold();
    await sql(
      `insert into bill_sub_categories (bill_id, amount, raw_name, position)
       values (?, 1, 'B', 2), (?, 1, 'A', 1)`,
      [s.c2, s.c2],
    );

    const c = await copy(s.h, s.b, 'Mine');

    expect(
      await sql(
        `select l.raw_name, l.position
           from bill_sub_categories l
           join bills b on b.id = l.bill_id
           join markets m on m.id = b.market_id
          where b.household_id = ? and m.name = 'Closed'
          order by l.position`,
        [c],
      ),
    ).toEqual([
      { raw_name: 'item', position: 0 },
      { raw_name: 'A', position: 1 },
      { raw_name: 'B', position: 2 },
    ]);
  });

  it('copies the names of markets (HAN-74)', async () => {
    const s = await seedRichHousehold();
    const other = await member(s.h, 'Theirs');
    const linella = await insertId(
      `insert into markets (household_id, name) values (?, 'Linella')`,
      [s.h],
    );
    await sql(
      `insert into market_names (household_id, market_id, name, key, source, created_at)
       values (?, ?, 'Linella 222', 'linella', 'bank', '2026-01-02T03:04:05Z'),
              (?, ?, 'Linella 35', null, 'manual', '2026-01-03T03:04:05Z')`,
      [s.h, linella, s.h, linella],
    );
    const namesIn = (h: string): Promise<unknown[]> =>
      sql(
        `select n.id, n.name, n.key, n.source, n.created_at::text, m.name as market,
                m.household_id = n.household_id as inside
           from market_names n join markets m on m.id = n.market_id
          where n.household_id = ? order by n.name`,
        [h],
      );
    const source = await namesIn(s.h);

    const [first, second] = await orm.em.fork().transactional(async (tx) => {
      const maps = await buildCopyMaps(tx, {
        id: s.h,
        name: 'Shared',
        currency: Currency.EUR,
      });
      return [
        await copyHouseholdForMember(tx, maps, {
          user_id: s.b,
          display_name: 'Mine',
        }),
        await copyHouseholdForMember(tx, maps, {
          user_id: other,
          display_name: 'Theirs',
        }),
      ];
    });

    const withoutIds = (rows: unknown[]): unknown[] =>
      rows.map((row) => ({ ...(row as object), id: null }));
    expect(source).toHaveLength(2);
    expect(source).toEqual([
      expect.objectContaining({ market: 'Linella', inside: true }),
      expect.objectContaining({ market: 'Linella', inside: true }),
    ]);
    expect(withoutIds(await namesIn(first))).toEqual(withoutIds(source));
    expect(withoutIds(await namesIn(second))).toEqual(withoutIds(source));
    expect(await namesIn(s.h)).toEqual(source);
  });

  it('copies the category of a market (HAN-73)', async () => {
    const s = await seedRichHousehold();
    const food = await category(s.h, 'Remembered');
    const shop = await subCategory(food, 'Shop');
    const gone = await category(s.h, 'Forgotten', true);
    await sql(
      `insert into markets (household_id, name, category_id, sub_category_id,
                            category_source, category_set_at)
       values (?, 'Linella', ?, ?, 'user', '2026-01-02T03:04:05Z'),
              (?, 'Lidl', ?, null, 'ai', '2026-01-03T03:04:05Z')`,
      [s.h, food, shop, s.h, gone],
    );
    const rulesIn = (h: string): Promise<unknown[]> =>
      sql(
        `select m.name, c.name as category, sc.name as sub_category,
                m.category_source, m.category_set_at::text,
                c.household_id = m.household_id as inside,
                sc.category_id = c.id as sub_inside
           from markets m
           join categories c on c.id = m.category_id
           left join sub_categories sc on sc.id = m.sub_category_id
          where m.household_id = ? order by m.name`,
        [h],
      );
    const source = await rulesIn(s.h);

    const c = await copy(s.h, s.b, 'Mine');

    expect(source).toEqual([
      expect.objectContaining({ name: 'Lidl', category: 'Forgotten' }),
      expect.objectContaining({
        category: 'Remembered',
        sub_category: 'Shop',
        inside: true,
        sub_inside: true,
      }),
    ]);
    expect(await rulesIn(c)).toEqual(source);
    expect(await rulesIn(s.h)).toEqual(source);
  });

  it('drops the category of a market that came after the maps (HAN-73)', async () => {
    const s = await seedRichHousehold();
    const linella = randomUUID();
    await sql(
      `insert into markets (id, household_id, name) values (?, ?, 'Linella')`,
      [linella, s.h],
    );

    const c = await orm.em.fork().transactional(async (tx) => {
      const maps = await buildCopyMaps(tx, {
        id: s.h,
        name: 'Shared',
        currency: Currency.EUR,
      });
      const late = await category(s.h, 'Late');
      await sql(
        `update markets set category_id = ?, category_source = 'user',
                            category_set_at = now() where id = ?`,
        [late, linella],
      );
      return copyHouseholdForMember(tx, maps, {
        user_id: s.b,
        display_name: 'Mine',
      });
    });

    expect(
      await sql(
        `select category_id, sub_category_id, category_source, category_set_at
           from markets where household_id = ? and name = 'Linella'`,
        [c],
      ),
    ).toEqual([
      {
        category_id: null,
        sub_category_id: null,
        category_source: null,
        category_set_at: null,
      },
    ]);
  });

  it('copies limits and marks of groups', async () => {
    const s = await seedRichHousehold();

    const c = await copy(s.h, s.b, 'Mine');

    const { live, deleted } = await kitchens(c);
    const limit = {
      category_id: null,
      period_type: 'MONTHLY',
      currency: 'EUR',
      created_by_id: s.a,
    };
    expect(
      await sql(
        `select group_id, category_id, period_type, amount::int as amount, currency,
                effective_from::text as effective_from, effective_to::text as effective_to, created_by_id
           from category_limits where household_id = ? and group_id is not null
          order by category_limits.effective_from, category_limits.amount`,
        [c],
      ),
    ).toEqual([
      {
        ...limit,
        group_id: deleted,
        amount: 50,
        effective_from: '2026-01-01',
        effective_to: '2026-02-01',
      },
      {
        ...limit,
        group_id: live,
        amount: 400,
        effective_from: '2026-01-01',
        effective_to: '2026-06-01',
      },
      {
        ...limit,
        group_id: live,
        amount: 450,
        effective_from: '2026-06-01',
        effective_to: null,
      },
    ]);
    expect(
      await sql(
        `select group_id, category_id, period_type, period_start::text as period_start, created_by_id
           from category_limit_carry_stops where household_id = ? and group_id is not null`,
        [c],
      ),
    ).toEqual([
      {
        group_id: live,
        category_id: null,
        period_type: 'MONTHLY',
        period_start: '2026-09-01',
        created_by_id: s.a,
      },
    ]);
  });

  it('skips a limit whose target is in no map', async () => {
    const s = await seedRichHousehold();

    const c = await orm.em.fork().transactional(async (tx) => {
      const maps = await buildCopyMaps(tx, {
        id: s.h,
        name: 'Shared',
        currency: Currency.EUR,
      });
      // Committed by another connection after the rows to copy were picked.
      const late = await insertId(
        `insert into category_groups (household_id, name) values (?, 'Late')`,
        [s.h],
      );
      await sql(
        `insert into category_limits (household_id, group_id, period_type, amount, currency, effective_from)
         values (?, ?, 'MONTHLY', 10, 'EUR', '2026-01-01')`,
        [s.h, late],
      );
      await sql(
        `insert into category_limit_carry_stops (household_id, group_id, period_type, period_start)
         values (?, ?, 'MONTHLY', '2026-01-01')`,
        [s.h, late],
      );
      return copyHouseholdForMember(tx, maps, {
        user_id: s.b,
        display_name: 'Mine',
      });
    });

    expect(await counts(c)).toEqual(richCounts);
  });

  it('remaps links inside the copy', async () => {
    const s = await seedRichHousehold();
    const c = await copy(s.h, s.b, 'Mine');

    const cat = (name: string): Promise<string> =>
      idBy(`select id from categories where household_id = ? and name = ?`, [
        c,
        name,
      ]);
    const sub = (name: string): Promise<string> =>
      idBy(
        `select s.id from sub_categories s join categories c on c.id = s.category_id
          where c.household_id = ? and s.name = ?`,
        [c, name],
      );
    const food = await cat('Food');
    const old = await cat('Old');
    const fruit = await sub('Fruit');
    const gone = await sub('Gone');
    const closed = await idBy(
      `select id from markets where household_id = ? and name = 'Closed' and deleted_at is not null`,
      [c],
    );
    const shop = await idBy(
      `select id from markets where household_id = ? and name = 'Shop' and deleted_at is null`,
      [c],
    );
    expect(
      await one(`select category_id from sub_categories where id = ?`, [gone]),
    ).toEqual({ category_id: food });

    const c1 = await idBy(
      `select id from bills where household_id = ? and market_id = ?`,
      [c, shop],
    );
    const c2 = await idBy(
      `select id from bills where household_id = ? and market_id = ?`,
      [c, closed],
    );
    const d1 = await one<{ duplicate_of_id: string }>(
      `select duplicate_of_id from bills where household_id = ? and status = 'duplicate'`,
      [c],
    );
    expect(d1.duplicate_of_id).toBe(c1);

    const lines = await sql<
      {
        amount: string;
        category_id: string | null;
        sub_category_id: string | null;
      }[]
    >(
      `select amount, category_id, sub_category_id from bill_sub_categories
        where bill_id = ? order by amount desc`,
      [c1],
    );
    expect(
      lines.map((l) => [Number(l.amount), l.category_id, l.sub_category_id]),
    ).toEqual([
      [10, food, fruit],
      [5, food, gone],
      [2, null, null],
    ]);
    expect(
      await one(
        `select category_id from bill_sub_categories where bill_id = ?`,
        [c2],
      ),
    ).toEqual({ category_id: old });

    const dr = await one<{ ai_request_id: string; image_sha256: string }>(
      `select ai_request_id, image_sha256 from bills where household_id = ? and status = 'draft'`,
      [c],
    );
    expect(dr).toEqual({ ai_request_id: s.ai, image_sha256: 'abc' });
    const f1 = await one(
      `select parse_error_code, parse_error_message, purchase_time::text as purchase_time, source
         from bills where household_id = ? and status = 'failed'`,
      [c],
    );
    expect(f1).toEqual({
      parse_error_code: 'ai_failed',
      parse_error_message: 'boom',
      purchase_time: '12:34:56',
      source: 'photo',
    });
    expect(
      await one(`select created_by_user_id from bills where id = ?`, [c2]),
    ).toEqual({ created_by_user_id: s.b });

    const dismissal = await one(
      `select bill_id, other_bill_id, dismissed_by_user_id from bill_duplicate_dismissals where household_id = ?`,
      [c],
    );
    const [lo, hi] = c1 < c2 ? [c1, c2] : [c2, c1];
    expect(dismissal).toEqual({
      bill_id: lo,
      other_bill_id: hi,
      dismissed_by_user_id: s.a,
    });

    const limits = await sql<Record<string, unknown>[]>(
      `select category_id, period_type, amount::int as amount, currency,
              effective_from::text as effective_from, effective_to::text as effective_to, created_by_id
         from category_limits where household_id = ? and category_id is not null order by effective_from`,
      [c],
    );
    const limit = {
      category_id: food,
      period_type: 'MONTHLY',
      currency: 'EUR',
      created_by_id: s.a,
    };
    expect(limits).toEqual([
      {
        ...limit,
        amount: 100,
        effective_from: '2026-01-01',
        effective_to: '2026-06-01',
      },
      {
        ...limit,
        amount: 150,
        effective_from: '2026-06-01',
        effective_to: null,
      },
    ]);
    expect(
      await one(
        `select category_id, period_start::text as period_start from category_limit_carry_stops
          where household_id = ? and category_id is not null`,
        [c],
      ),
    ).toEqual({ category_id: food, period_start: '2026-10-01' });
  });

  /** The copy of an import: the file is the same. */
  const copiedImport = (importId: string, c: string): Promise<string> =>
    idBy(
      `select i.id from bank_imports i join bank_imports s on s.file_sha256 = i.file_sha256
        where s.id = ? and i.household_id = ?`,
      [importId, c],
    );

  // HAN-277: a statement uploaded again adds nothing to the copy either.
  it('copies confirmed imports', async () => {
    const s = await seedRichHousehold();

    const c = await copy(s.h, s.b, 'Mine');

    const confirmed = (h: string): Promise<unknown[]> =>
      sql(
        `select bank, format, file_sha256, status, error_code, created_by_user_id, created_at, confirmed_at
           from bank_imports where household_id = ? and status = 'confirmed' order by file_sha256`,
        [h],
      );
    const copied = await confirmed(c);
    expect(copied).toHaveLength(2);
    expect(copied).toEqual(await confirmed(s.h));
    expect((await counts(c)).bank_imports).toBe(2);
  });

  it('copies the warnings of a statement without their text', async () => {
    const s = await seedRichHousehold();
    const warnings = [
      { kind: 'unread_row', page: 3, text: 'P2P IVAN' },
      { kind: 'total_missing', total: 'in' },
    ];
    await sql('update bank_imports set warnings = ?::jsonb where id = ?', [
      JSON.stringify(warnings),
      s.statement,
    ]);
    await sql(
      `insert into bank_imports (household_id, format, file_sha256, status, error_code)
       values (?, 'pdf', ?, 'failed', 'unsupported_file')`,
      [s.h, randomSha()],
    );

    const c = await copy(s.h, s.b, 'Mine');

    const warningsIn = (h: string): Promise<unknown[]> =>
      sql(
        `select bank, warnings from bank_imports
          where household_id = ? and status = 'confirmed' order by warnings`,
        [h],
      );
    expect(await warningsIn(c)).toEqual([
      { bank: 'maib', warnings: [] },
      {
        bank: 'maib',
        warnings: [
          { kind: 'unread_row', page: 3 },
          { kind: 'total_missing', total: 'in' },
        ],
      },
    ]);
    expect((await counts(c)).bank_imports).toBe(2);
    expect(await warningsIn(s.h)).toContainEqual({ bank: 'maib', warnings });
  });

  it('remaps statement rows inside the copy', async () => {
    const s = await seedRichHousehold();

    const c = await copy(s.h, s.b, 'Mine');

    const billAt = (marketName: string): Promise<string> =>
      idBy(
        `select b.id from bills b join markets m on m.id = b.market_id
          where b.household_id = ? and m.name = ?`,
        [c, marketName],
      );
    const statement = await copiedImport(s.statement, c);
    const kept = { raw_merchant: 'LINELLA 222' };
    const gone = { status: 'skipped_by_user', bill_id: null, ...kept };
    expect(
      await sql(
        `select status, bill_id, raw_merchant from bank_transactions
          where import_id = ? order by row_index`,
        [statement],
      ),
    ).toEqual([
      { status: 'created', bill_id: await billAt('Shop'), ...kept },
      { status: 'linked', bill_id: await billAt('Closed'), ...kept },
      gone,
      gone,
      { status: 'skipped', bill_id: null, raw_merchant: '' },
      gone,
    ]);

    const sameInBoth = (importId: string): Promise<unknown[]> =>
      sql(
        `select row_index, fingerprint, account_mask, amount, currency, operation_date, type
           from bank_transactions where import_id = ? order by row_index`,
        [importId],
      );
    expect(await sameInBoth(statement)).toEqual(await sameInBoth(s.statement));

    const original = await idBy(
      `select id from bank_transactions where import_id = ? and row_index = 0`,
      [statement],
    );
    expect(
      await sql(
        `select status, duplicate_of_id from bank_transactions
          where household_id = ? and import_id <> ? order by row_index`,
        [c, statement],
      ),
    ).toEqual([
      { status: 'already_imported', duplicate_of_id: original },
      { status: 'already_imported', duplicate_of_id: null },
    ]);
  });

  it('leaves suggested categories out of the copy (HAN-79)', async () => {
    const s = await seedRichHousehold();
    const suggested = `select category_id, sub_category_id, category_confidence::text as confidence
      from bank_transactions where import_id = ? and row_index = 0`;
    await sql(
      `update bank_transactions
          set category_id = ?, sub_category_id = ?, category_confidence = 0.9
        where import_id = ? and row_index = 0`,
      [s.food, s.fruit, s.statement],
    );

    const c = await copy(s.h, s.b, 'Mine');

    expect(await one(suggested, [await copiedImport(s.statement, c)])).toEqual({
      category_id: null,
      sub_category_id: null,
      confidence: null,
    });
    expect(await one(suggested, [s.statement])).toEqual({
      category_id: s.food,
      sub_category_id: s.fruit,
      confidence: '0.9000',
    });
  });

  it('leaves private text and balances out of the copy', async () => {
    const s = await seedRichHousehold();

    const c = await copy(s.h, s.b, 'Mine');

    const rows = await sql<{ text: string }[]>(
      `select row_to_json(t)::text as text from bank_transactions t where household_id = ?`,
      [c],
    );
    expect(rows).toHaveLength(8);
    for (const { text } of rows) {
      expect(text).not.toMatch(/POPESCU|private text/);
      expect(text).toContain('"raw_description":null');
      expect(text).toContain('"balance_after":null');
    }
    expect(
      await one(
        `select count(raw_description)::int as descriptions, count(balance_after)::int as balances,
                count(*) filter (where raw_merchant <> '')::int as merchants
           from bank_transactions where import_id = ?`,
        [s.statement],
      ),
    ).toEqual({ descriptions: 6, balances: 6, merchants: 6 });
  });

  it('recognizes a copied transaction in the next statement', async () => {
    const s = await seedRichHousehold();
    const c = await copy(s.h, s.b, 'Mine');
    const next = await bankImport(c, 'pending');
    // Row 0 has its bill in the copy, the bill of row 2 was moved.
    const repeated = await sql<{ fingerprint: string }[]>(
      `select fingerprint from bank_transactions
        where import_id = ? and row_index in (0, 2) order by row_index`,
      [s.statement],
    );
    for (const [index, { fingerprint }] of repeated.entries()) {
      await bankRow(next, c, index, { fingerprint });
    }

    const marked = await orm.em
      .fork()
      .transactional((tx) =>
        new BankTransactionDedupService().markAlreadyImported(tx, next),
      );

    expect(marked).toBe(2);
    const originals = await sql<{ id: string }[]>(
      `select id from bank_transactions
        where import_id = ? and row_index in (0, 2) order by row_index`,
      [await copiedImport(s.statement, c)],
    );
    expect(
      await sql(
        `select status, duplicate_of_id from bank_transactions
          where import_id = ? order by row_index`,
        [next],
      ),
    ).toEqual(
      originals.map(({ id }) => ({
        status: 'already_imported',
        duplicate_of_id: id,
      })),
    );
  });

  it('names the copy by the main name when display_name is blank', async () => {
    const a = await user();
    const h = await household(a, 'Family');
    const b = await member(h, null);
    await category(h, 'Food');

    const c = await copy(h, b, '  ', 'Family');

    expect(await one(`select name from households where id = ?`, [c])).toEqual({
      name: 'Family',
    });
  });

  it('copies an empty budget', async () => {
    const a = await user();
    const h = await household(a);
    const b = await member(h, 'Solo');
    await category(h, 'Only');

    const c = await copy(h, b, 'Solo');

    expect(await counts(c)).toEqual({
      category_groups: 0,
      categories: 1,
      sub_categories: 0,
      markets: 0,
      market_names: 0,
      bills: 0,
      bill_sub_categories: 0,
      bill_duplicate_dismissals: 0,
      category_limits: 0,
      category_limit_carry_stops: 0,
      bank_imports: 0,
      bank_transactions: 0,
    });
  });

  // HAN-163: a copy remembers its nearest source.
  it('points a copy of a copy at the nearest source', async () => {
    const a = await user();
    const h = await household(a);
    const b = await member(h, 'Mine');

    const first = await copy(h, b, 'A');
    const second = await copy(first, b, 'B');

    expect(
      await one(`select copied_from_id from households where id = ?`, [second]),
    ).toEqual({ copied_from_id: first });
  });

  it('nulls copied_from_id when the source row is removed', async () => {
    const a = await user();
    const h = await household(a);
    const b = await member(h, 'Mine');
    const c = await copy(h, b, 'Mine');

    await sql(`delete from household_members where household_id = ?`, [h]);
    await sql(`delete from households where id = ?`, [h]);

    expect(
      await one(`select copied_from_id from households where id = ?`, [c]),
    ).toEqual({ copied_from_id: null });
  });

  it('copies twice from one set of maps', async () => {
    const s = await seedRichHousehold();
    const other = await member(s.h, 'Theirs');

    const [first, second] = await orm.em.fork().transactional(async (tx) => {
      const maps = await buildCopyMaps(tx, {
        id: s.h,
        name: 'Shared',
        currency: Currency.EUR,
      });
      return [
        await copyHouseholdForMember(tx, maps, {
          user_id: s.b,
          display_name: 'Mine',
        }),
        await copyHouseholdForMember(tx, maps, {
          user_id: other,
          display_name: 'Theirs',
        }),
      ];
    });

    expect(first).not.toBe(second);
    expect(await counts(first)).toEqual(richCounts);
    expect(await counts(second)).toEqual(richCounts);
    const firstIds = new Set(await ids(first));
    for (const id of await ids(second)) expect(firstIds.has(id)).toBe(false);
    expect(
      await sql(
        `select id, name from households where id in (?, ?) order by name`,
        [first, second],
      ),
    ).toEqual([
      { id: first, name: 'Mine' },
      { id: second, name: 'Theirs' },
    ]);
  });
});
