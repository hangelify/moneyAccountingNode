import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Bill } from '../../entities/bill.entity';
import { Market } from '../../entities/market.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { defined } from '../../common/testing/defined';
import { ExchangeRateService } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import { MarketService } from '../market';
import { BillCrudService } from './bill-crud.service';
import { BillDuplicatesService } from './bill-duplicates.service';
import { BillConversionService } from './household-conversion';

jest.setTimeout(30_000);

// A bill's lines keep the order they were entered in (HAN-245).
describe('bill line order (PostgreSQL)', () => {
  let orm: MikroORM;
  let userId: string;
  let householdId: string;

  const sql = <T = unknown>(
    query: string,
    params: unknown[] = [],
  ): Promise<T[]> => orm.em.getConnection().execute<T[]>(query, params);

  /** A service on its own entity manager: nothing is read from memory. */
  function crud(): BillCrudService {
    const fork = orm.em.fork();
    const rates = new ExchangeRateService(fork, new StubProvider());
    return new BillCrudService(
      fork.getRepository(Bill),
      fork.getRepository(Market),
      fork.getRepository(SubCategory),
      fork,
      rates,
      new BillConversionService(fork, rates),
      new BillDuplicatesService(fork),
      new MarketService(fork.getRepository(Market), fork),
    );
  }

  const names = (items: { raw_name: string }[]): string[] =>
    items.map((i) => i.raw_name);

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    userId = randomUUID();
    householdId = randomUUID();
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Order', ?, 'x')`,
      [userId, `order-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'Order', ?, 'EUR')`,
      [householdId, userId],
    );
  });

  afterEach(async () => {
    await sql('delete from bills where household_id = ?', [householdId]);
  });

  afterAll(async () => {
    await sql('delete from households where id = ?', [householdId]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  describe('reads', () => {
    const IN_ORDER = ['Milk', 'Bread', 'Apples'];

    /** A bill whose lines were written in another order than their places. */
    async function shuffledBill(
      lines: [string, number][] = [
        ['Apples', 2],
        ['Milk', 0],
        ['Bread', 1],
      ],
      { status = 'confirmed', sha }: { status?: string; sha?: string } = {},
    ): Promise<string> {
      const id = randomUUID();
      await sql(
        `insert into bills (id, household_id, amount, bill_date, status, source, image_sha256)
         values (?, ?, ?, '2026-05-07', ?, 'photo', ?)`,
        [id, householdId, lines.length, status, sha ?? null],
      );
      for (const [name, position] of lines) {
        await sql(
          `insert into bill_sub_categories (bill_id, raw_name, amount, position) values (?, ?, 1, ?)`,
          [id, name, position],
        );
      }
      return id;
    }

    it('getBill answers lines by position', async () => {
      const id = await shuffledBill();

      const bill = await crud().getBill(id, householdId);

      expect(names(bill.items)).toEqual(IN_ORDER);
    });

    it('listDrafts answers lines by position', async () => {
      await shuffledBill(undefined, { status: 'draft' });

      const { data } = await crud().listDrafts(householdId, {});

      expect(names(defined(data[0]).items)).toEqual(IN_ORDER);
    });

    it('findDraftByImageHash answers items by position', async () => {
      const sha = 'a'.repeat(64);
      await shuffledBill(undefined, { status: 'draft', sha });

      const found = await crud().findDraftByImageHash(householdId, sha);

      expect(found?.parsed.items.map((i) => i.name)).toEqual(IN_ORDER);
    });

    it('an update without items keeps the order', async () => {
      const id = await shuffledBill();

      const updated = await crud().updateBill(id, householdId, {
        bill_date: '2026-05-20',
      });

      expect(names(updated.items)).toEqual(IN_ORDER);
      const read = await crud().getBill(id, householdId);
      expect(names(read.items)).toEqual(IN_ORDER);
    });

    // Saved by the previous version while the new one was being deployed.
    it('lines without positions keep one order', async () => {
      const id = await shuffledBill([
        ['Milk', 0],
        ['Bread', 0],
        ['Apples', 0],
        ['Soap', 0],
        ['Brush', 0],
      ]);
      const expected = (
        await sql<{ id: string }>(
          `select id from bill_sub_categories where bill_id = ? order by id`,
          [id],
        )
      ).map((r) => r.id);

      const first = await crud().getBill(id, householdId);
      const updated = await crud().updateBill(id, householdId, {
        bill_date: '2026-05-20',
      });
      const second = await crud().getBill(id, householdId);

      for (const { items } of [first, updated, second]) {
        expect(items.map((i) => i.id)).toEqual(expected);
      }
    });
  });
});
