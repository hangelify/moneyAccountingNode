import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/core';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Test } from '@nestjs/testing';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { lineTargetSql } from './limited-categories';

jest.setTimeout(60_000);

const FROM = '2026-10-01';
const TO = '2026-11-01';

/** A household with categories Bread and Cat, groups Pets and Food. */
interface World {
  hid: string;
  bread: string;
  cat: string;
  pets: string;
  food: string;
}

// Which limit a bill line counts against in a period (HAN-196): a manual
// group with a limit, else the category with a limit, else the line's group
// (manual or the category's) with a limit, else none ("other").
describe('line limit target (PostgreSQL)', () => {
  let orm: MikroORM;
  const userId = randomUUID();
  const households: string[] = [];

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T> => orm.em.getConnection().execute(query, params) as Promise<T>;

  async function world(): Promise<World> {
    const hid = randomUUID();
    households.push(hid);
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'Lt', ?, 'EUR')`,
      [hid, userId],
    );
    const w: World = {
      hid,
      bread: randomUUID(),
      cat: randomUUID(),
      pets: randomUUID(),
      food: randomUUID(),
    };
    for (const [id, name] of [
      [w.pets, 'Pets'],
      [w.food, 'Food'],
    ]) {
      await sql(
        `insert into category_groups (id, household_id, name) values (?, ?, ?)`,
        [id, hid, name],
      );
    }
    for (const [id, name] of [
      [w.bread, 'Bread'],
      [w.cat, 'Cat'],
    ]) {
      await sql(
        `insert into categories (id, name, household_id) values (?, ?, ?)`,
        [id, name, hid],
      );
    }
    return w;
  }

  async function limit(
    hid: string,
    target: { category?: string; group?: string },
    range: { from?: string; to?: string | null; type?: string } = {},
  ): Promise<void> {
    await sql(
      `insert into category_limits (id, household_id, category_id, group_id, period_type,
                                    amount, currency, effective_from, effective_to)
       values (?, ?, ?, ?, ?, 100, 'EUR', ?, ?)`,
      [
        randomUUID(),
        hid,
        target.category ?? null,
        target.group ?? null,
        range.type ?? 'MONTHLY',
        range.from ?? '2026-09-01',
        range.to ?? null,
      ],
    );
  }

  /** One line of a confirmed bill on 2026-10-10. */
  async function line(
    hid: string,
    categoryId: string | null,
    manualGroup: string | null = null,
  ): Promise<string> {
    const billId = randomUUID();
    await sql(
      `insert into bills (id, household_id, created_by_user_id, bill_date, amount, status, currency)
       values (?, ?, ?, '2026-10-10', 10, 'confirmed', 'EUR')`,
      [billId, hid, userId],
    );
    const id = randomUUID();
    await sql(
      `insert into bill_sub_categories (id, bill_id, category_id, group_id, raw_name, product_count, amount)
       values (?, ?, ?, ?, 'item', 1, 10)`,
      [id, billId, categoryId, manualGroup],
    );
    return id;
  }

  async function target(
    hid: string,
    lineId: string,
    range: { from: string; to: string } = { from: FROM, to: TO },
  ): Promise<string | null> {
    const t = lineTargetSql('l', hid, {
      from: { sql: '?::date', params: [range.from] },
      to: { sql: '?::date', params: [range.to] },
    });
    const rows = await sql<{ t: string | null }[]>(
      `SELECT ${t.sql} AS t FROM bill_sub_categories l WHERE l.id = ?`,
      [...t.params, lineId],
    );
    return rows[0]?.t ?? null;
  }

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [
        MikroOrmModule.forRoot({
          ...createMikroOrmConfig(),
          allowGlobalContext: true,
        }),
      ],
    }).compile();
    orm = mod.get(MikroORM);
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Lt', ?, 'x')`,
      [userId, `line-target-${userId}@example.com`],
    );
  });

  afterAll(async () => {
    const arr = `{${households.join(',')}}`;
    const inHh = 'household_id = any(?::uuid[])';
    await sql(`delete from category_limits where ${inHh}`, [arr]);
    await sql(
      `delete from bill_sub_categories where bill_id in (select id from bills where ${inHh})`,
      [arr],
    );
    await sql(`delete from bills where ${inHh}`, [arr]);
    await sql(`delete from categories where ${inHh}`, [arr]);
    await sql(`delete from category_groups where ${inHh}`, [arr]);
    await sql(`delete from households where id = any(?::uuid[])`, [arr]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  it('a manual group with a limit wins over a category limit', async () => {
    const w = await world();
    await limit(w.hid, { category: w.bread });
    await limit(w.hid, { group: w.pets });
    const l = await line(w.hid, w.bread, w.pets);
    expect(await target(w.hid, l)).toBe(`group:${w.pets}`);
  });

  it('a manual group without a limit leaves the line to its category limit', async () => {
    const w = await world();
    await limit(w.hid, { category: w.bread });
    const l = await line(w.hid, w.bread, w.pets);
    expect(await target(w.hid, l)).toBe(`category:${w.bread}`);
  });

  it('a manual group without a limit hides the limited group of the category', async () => {
    const w = await world();
    await sql('update categories set group_id = ? where id = ?', [
      w.food,
      w.bread,
    ]);
    await limit(w.hid, { group: w.food });
    const l = await line(w.hid, w.bread, w.pets);
    expect(await target(w.hid, l)).toBeNull();
  });

  it('a category with a limit', async () => {
    const w = await world();
    await limit(w.hid, { category: w.bread });
    const l = await line(w.hid, w.bread);
    expect(await target(w.hid, l)).toBe(`category:${w.bread}`);
  });

  it('the group of the category with a limit', async () => {
    const w = await world();
    await sql('update categories set group_id = ? where id = ?', [
      w.food,
      w.bread,
    ]);
    await limit(w.hid, { group: w.food });
    const l = await line(w.hid, w.bread);
    expect(await target(w.hid, l)).toBe(`group:${w.food}`);
  });

  it('a group-only line with a limited manual group', async () => {
    const w = await world();
    await limit(w.hid, { group: w.pets });
    const l = await line(w.hid, null, w.pets);
    expect(await target(w.hid, l)).toBe(`group:${w.pets}`);
  });

  it('no category and no group: none', async () => {
    const w = await world();
    await limit(w.hid, { category: w.bread });
    const l = await line(w.hid, null);
    expect(await target(w.hid, l)).toBeNull();
  });

  it('a category without a limit and without a group: none', async () => {
    const w = await world();
    await limit(w.hid, { category: w.bread });
    const l = await line(w.hid, w.cat);
    expect(await target(w.hid, l)).toBeNull();
  });

  it('both a category and its group limited in the period: the category', async () => {
    const w = await world();
    await sql('update categories set group_id = ? where id = ?', [
      w.food,
      w.bread,
    ]);
    await limit(w.hid, { category: w.bread }, { to: '2026-10-15' });
    await limit(w.hid, { group: w.food }, { from: '2026-10-15' });
    const l = await line(w.hid, w.bread);
    expect(await target(w.hid, l)).toBe(`category:${w.bread}`);
  });

  it('a limit ending at the period start does not count', async () => {
    const w = await world();
    await limit(w.hid, { category: w.bread }, { to: FROM });
    const l = await line(w.hid, w.bread);
    expect(await target(w.hid, l)).toBeNull();
  });

  it('a limit starting at the period end does not count', async () => {
    const w = await world();
    await limit(w.hid, { category: w.bread }, { from: TO });
    const l = await line(w.hid, w.bread);
    expect(await target(w.hid, l)).toBeNull();
  });

  it('a limit of another period type counts', async () => {
    const w = await world();
    await limit(
      w.hid,
      { category: w.bread },
      { from: FROM, type: 'QUARTERLY' },
    );
    const l = await line(w.hid, w.bread);
    expect(await target(w.hid, l)).toBe(`category:${w.bread}`);
  });

  it('a category moved into a limited group after the bill: the group', async () => {
    const w = await world();
    const l = await line(w.hid, w.bread);
    await sql('update categories set group_id = ? where id = ?', [
      w.food,
      w.bread,
    ]);
    await limit(w.hid, { group: w.food });
    expect(await target(w.hid, l)).toBe(`group:${w.food}`);
  });

  it('a limit row of another household does not count', async () => {
    const w = await world();
    const other = await world();
    await limit(other.hid, { category: w.bread });
    await limit(other.hid, { group: w.pets });
    const l = await line(w.hid, w.bread, w.pets);
    expect(await target(w.hid, l)).toBeNull();
  });
});
