import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/core';
import { MikroOrmModule } from '@mikro-orm/nestjs';
import { Test } from '@nestjs/testing';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { LimitPeriodType } from '../../types/limit-period-type.enum';
import { ExchangeRateModule } from '../exchange-rate/exchange-rate.module';
import { EXCHANGE_RATE_PROVIDER } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import { LimitReportService } from './limit-report.service';

// Load check of the limits report (HAN-197), opt-in: LIMIT_REPORT_BENCH=1.
// ~20 000 lines over three years, four limited groups with three-year
// chains. Prints the median report time and the plan of the spending query;
// asserts nothing about time.

jest.setTimeout(300_000);

const run = process.env['LIMIT_REPORT_BENCH'] ? describe : describe.skip;
const NOW = new Date('2026-11-15T10:00:00Z');
const RUNS = 5;

const pgArray = (ids: string[]): string => `{${ids.join(',')}}`;

run('limits report load (PostgreSQL)', () => {
  let orm: MikroORM;
  let reports: LimitReportService;
  const userId = randomUUID();
  const hid = randomUUID();

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T> => orm.em.getConnection().execute(query, params) as Promise<T>;

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      imports: [
        MikroOrmModule.forRoot({
          ...createMikroOrmConfig(),
          allowGlobalContext: true,
        }),
        ExchangeRateModule,
      ],
      providers: [LimitReportService],
    })
      .overrideProvider(EXCHANGE_RATE_PROVIDER)
      .useValue(new StubProvider('TEST-BENCH'))
      .compile();
    orm = mod.get(MikroORM);
    reports = mod.get(LimitReportService);

    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Bench', ?, 'x')`,
      [userId, `limit-bench-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'Bench', ?, 'EUR')`,
      [hid, userId],
    );
    const groups = Array.from({ length: 4 }, () => randomUUID());
    for (const [i, id] of groups.entries()) {
      await sql(
        `insert into category_groups (id, household_id, name) values (?, ?, ?)`,
        [id, hid, `Group ${String(i)}`],
      );
    }
    const categories = Array.from({ length: 30 }, () => randomUUID());
    for (const [i, id] of categories.entries()) {
      await sql(
        `insert into categories (id, name, household_id, group_id) values (?, ?, ?, ?)`,
        [id, `Category ${String(i)}`, hid, i < 20 ? groups[i % 4] : null],
      );
    }
    const limited: ['group_id' | 'category_id', string][] = [
      ...groups.map((id): ['group_id', string] => ['group_id', id]),
      ...categories
        .slice(20, 25)
        .map((id): ['category_id', string] => ['category_id', id]),
    ];
    for (const [column, id] of limited) {
      await sql(
        `insert into category_limits (household_id, ${column}, period_type, amount, currency, effective_from)
         values (?, ?, 'MONTHLY', 400, 'EUR', '2024-01-01')`,
        [hid, id],
      );
    }
    await sql(
      `insert into bills (id, household_id, created_by_user_id, bill_date, amount, status, currency)
       select gen_random_uuid(), ?, ?, date '2024-01-01' + (g % 1065), 50, 'confirmed', 'EUR'
       from generate_series(1, 4000) g`,
      [hid, userId],
    );
    await sql(
      `insert into bill_sub_categories (id, bill_id, category_id, raw_name, product_count, amount, group_id)
       select gen_random_uuid(), b.id,
              (?::uuid[])[1 + abs(hashtext(b.id::text || n)) % 30],
              'item', 1, 10,
              CASE WHEN abs(hashtext(n || b.id::text)) % 20 = 0
                   THEN (?::uuid[])[1 + n % 4] END
       from bills b cross join generate_series(1, 5) n
       where b.household_id = ?`,
      [pgArray(categories), pgArray(groups), hid],
    );
  });

  afterAll(async () => {
    await sql(`delete from category_limit_carry_stops where household_id = ?`, [
      hid,
    ]);
    await sql(`delete from category_limits where household_id = ?`, [hid]);
    await sql(
      `delete from bill_sub_categories where bill_id in (select id from bills where household_id = ?)`,
      [hid],
    );
    await sql(`delete from bills where household_id = ?`, [hid]);
    await sql(`delete from categories where household_id = ?`, [hid]);
    await sql(`delete from category_groups where household_id = ?`, [hid]);
    await sql(`delete from households where id = ?`, [hid]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  it('times the monthly report and explains the spending query', async () => {
    const connection = orm.em.getConnection();
    const execute = jest.spyOn(connection, 'execute');
    const report = (): ReturnType<LimitReportService['report']> =>
      reports.report(hid, LimitPeriodType.MONTHLY, '2026-11-15', NOW);

    const r = await report();
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const started = performance.now();
      await report();
      times.push(performance.now() - started);
    }
    const spending = execute.mock.calls.find(
      ([query]) =>
        typeof query === 'string' && query.includes('bill_sub_categories l'),
    );
    execute.mockRestore();
    if (!spending) throw new Error('The spending query was not run');
    const [query, params] = spending as [string, unknown[]];
    const plan = await sql<{ 'QUERY PLAN': string }[]>(
      `EXPLAIN (ANALYZE, BUFFERS) ${query}`,
      params,
    );

    times.sort((a, b) => a - b);
    process.stdout.write(
      [
        `limits report: median ${String(times[Math.floor(RUNS / 2)]?.toFixed(1))} ms of ${String(RUNS)}`,
        ...plan.map((row) => row['QUERY PLAN']),
        '',
      ].join('\n'),
    );
    expect(r.categories).toHaveLength(5);
    expect(r.groups).toHaveLength(4);
  });
});
