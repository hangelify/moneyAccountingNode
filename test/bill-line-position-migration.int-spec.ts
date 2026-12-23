import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../src/mikro-orm.config';
import { Migration20261215120000_AddBillLinePosition } from '../src/migrations/Migration20261215120000_AddBillLinePosition';

// Lines saved before HAN-245 have no place in their bill; the migration
// numbers them. Each test runs in a transaction that is rolled back.
describe('AddBillLinePosition migration (PostgreSQL)', () => {
  let orm: MikroORM;
  let trx: Awaited<
    ReturnType<ReturnType<MikroORM['em']['getConnection']>['begin']>
  >;
  let householdId: string;

  const conn = (): ReturnType<MikroORM['em']['getConnection']> =>
    orm.em.getConnection();
  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T[]> => conn().execute<T[]>(query, params, 'all', trx);

  const runMigration = async (): Promise<void> => {
    const migration = new Migration20261215120000_AddBillLinePosition(
      orm.em.getDriver(),
      orm.config,
    );
    migration.up();
    for (const query of migration.getQueries()) await sql(query as string);
  };

  const bill = async (): Promise<string> => {
    const id = randomUUID();
    await sql(
      `insert into bills (id, household_id, amount, bill_date) values (?, ?, 3, '2026-05-07')`,
      [id, householdId],
    );
    return id;
  };

  const line = (billId: string, name: string): Promise<unknown[]> =>
    sql(
      `insert into bill_sub_categories (bill_id, raw_name, amount) values (?, ?, 1)`,
      [billId, name],
    );

  const positions = async (billId: string): Promise<[string, number][]> => {
    const rows = await sql<{ raw_name: string; position: number }>(
      `select raw_name, position from bill_sub_categories where bill_id = ? order by position`,
      [billId],
    );
    return rows.map((r) => [r.raw_name, r.position]);
  };

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
  });

  afterAll(async () => {
    await orm.close();
  });

  beforeEach(async () => {
    trx = await conn().begin();
    // The budget revision triggers (HAN-269) are deferred to commit; this
    // transaction writes rows and then alters their tables, which Postgres
    // refuses while trigger events are pending.
    await conn().execute('set constraints all immediate', [], 'run', trx);
    // The test database is migrated already: back to the schema before.
    await sql(
      `alter table bill_sub_categories drop column if exists "position"`,
    );
    const userId = randomUUID();
    householdId = randomUUID();
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Lines', ?, 'x')`,
      [userId, `lines-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'Lines', ?, 'EUR')`,
      [householdId, userId],
    );
  });

  afterEach(async () => {
    await conn().rollback(trx);
  });

  it('numbers the lines of each bill from 0 in the order they were saved', async () => {
    const a = await bill();
    const b = await bill();
    await line(a, 'Milk');
    await line(b, 'Soap');
    await line(a, 'Bread');
    await line(a, 'Apples');
    await line(b, 'Brush');

    await runMigration();

    expect(await positions(a)).toEqual([
      ['Milk', 0],
      ['Bread', 1],
      ['Apples', 2],
    ]);
    expect(await positions(b)).toEqual([
      ['Soap', 0],
      ['Brush', 1],
    ]);
  });

  it('changes nothing but the position', async () => {
    const a = await bill();
    for (const name of ['Milk', 'Bread', 'Apples']) await line(a, name);
    const rows = (): Promise<Record<string, unknown>[]> =>
      sql(`select * from bill_sub_categories where bill_id = ? order by id`, [
        a,
      ]);
    const before = await rows();

    await runMigration();

    const after = (await rows()).map((row) => {
      const rest = { ...row };
      delete rest['position'];
      return rest;
    });
    expect(after).toEqual(before);
  });
});
