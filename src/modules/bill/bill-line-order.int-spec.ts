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
import type { BillDetailResponseDto } from './dto/bill-detail-response.dto';
import type { ParsedBillItemResponseDto } from './dto/parsed-bill-response.dto';
import { BillConversionService } from './household-conversion';

jest.setTimeout(30_000);

// A bill's lines keep the order they were entered in (HAN-245).
describe('bill line order (PostgreSQL)', () => {
  let orm: MikroORM;
  let userId: string;
  let householdId: string;
  /** Sub-category ids by name. */
  const subs = new Map<string, string>();
  // Neither alphabetic nor sorted by anything else a line holds.
  const RECEIPT = ['Milk', 'Bread', 'Apples', 'Soap', 'Brush'];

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
    const categoryId = randomUUID();
    await sql(
      `insert into categories (id, name, household_id) values (?, 'All', ?)`,
      [categoryId, householdId],
    );
    for (const name of RECEIPT) {
      const id = randomUUID();
      await sql(
        `insert into sub_categories (id, name, category_id) values (?, ?, ?)`,
        [id, name, categoryId],
      );
      subs.set(name, id);
    }
  });

  afterEach(async () => {
    await sql('delete from bills where household_id = ?', [householdId]);
  });

  afterAll(async () => {
    await sql(
      'delete from sub_categories where category_id in (select id from categories where household_id = ?)',
      [householdId],
    );
    await sql('delete from categories where household_id = ?', [householdId]);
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

  describe('writes', () => {
    interface Item {
      sub_category_id: string;
      product_count: number;
      amount: number;
    }
    const item = (name: string, amount = 1): Item => ({
      sub_category_id: defined(subs.get(name)),
      product_count: 1,
      amount,
    });

    /** The stored lines of a bill, by place. */
    const stored = (
      billId: string,
    ): Promise<{ raw_name: string; amount: number; position: number }[]> =>
      sql(
        `select raw_name, amount::float8 as amount, position
           from bill_sub_categories where bill_id = ? order by position, id`,
        [billId],
      );

    /** The bill reads back as `expected`, its lines numbered from 0. */
    async function expectOrder(
      billId: string,
      expected: string[],
    ): Promise<void> {
      const read = await crud().getBill(billId, householdId);
      expect(names(read.items)).toEqual(expected);
      expect(
        (await stored(billId)).map((l) => [l.raw_name, l.position]),
      ).toEqual(expected.map((name, i) => [name, i]));
    }

    const create = (lines: string[]): Promise<BillDetailResponseDto> =>
      crud().createBill(householdId, userId, {
        bill_date: '2026-05-07',
        total_amount: lines.length,
        items: lines.map((name) => item(name)),
      });

    async function draft(sha: string): Promise<string> {
      const { id } = await crud().createDraftFromParsed(householdId, userId, {
        draft_id: '',
        market_name: null,
        bill_date: '2026-05-07',
        currency: 'EUR',
        total_amount: RECEIPT.length,
        fiscal_register_id: null,
        fiscal_receipt_number: null,
        purchase_time: null,
        items: RECEIPT.map(
          (name): ParsedBillItemResponseDto => ({
            name,
            quantity: 1,
            unit: null,
            weight_kg: null,
            price_per_kg: null,
            final_price: 1,
            sub_category: null,
            category: null,
            group: null,
            category_confidence: 0,
          }),
        ),
      });
      await sql('update bills set image_sha256 = ? where id = ?', [sha, id]);
      return id;
    }

    it('createBill keeps the order of items', async () => {
      const bill = await create(RECEIPT);

      expect(names(bill.items)).toEqual(RECEIPT);
      await expectOrder(bill.id, RECEIPT);
    });

    it('two lines alike but for the amount keep their places', async () => {
      const bill = await crud().createBill(householdId, userId, {
        bill_date: '2026-05-07',
        total_amount: 6,
        items: [3, 1, 2].map((amount) => item('Milk', amount)),
      });

      expect(bill.items.map((i) => i.amount)).toEqual([3, 1, 2]);
      const read = await crud().getBill(bill.id, householdId);
      expect(read.items.map((i) => i.amount)).toEqual([3, 1, 2]);
      expect(
        (await stored(bill.id)).map((l) => [l.amount, l.position]),
      ).toEqual([
        [3, 0],
        [1, 1],
        [2, 2],
      ]);
    });

    it('a draft from a photo keeps the receipt order', async () => {
      const sha = 'b'.repeat(64);
      const id = await draft(sha);

      await expectOrder(id, RECEIPT);
      const { data } = await crud().listDrafts(householdId, {});
      expect(names(defined(data[0]).items)).toEqual(RECEIPT);
      const found = await crud().findDraftByImageHash(householdId, sha);
      expect(found?.parsed.items.map((i) => i.name)).toEqual(RECEIPT);
    });

    it('confirm keeps the order of items', async () => {
      const id = await draft('c'.repeat(64));
      const { items } = await crud().getBill(id, householdId);
      // Another order than the draft's: the request decides.
      const order = [...items].reverse();

      const confirmed = await crud().confirmBill(id, householdId, userId, {
        bill_date: '2026-05-07',
        total_amount: RECEIPT.length,
        items: order.map((i) => ({ id: i.id, product_count: 1, amount: 1 })),
      });

      expect(names(confirmed.items)).toEqual(names(order));
      await expectOrder(id, names(order));
    });

    it('an update puts a new line last and closes the gap', async () => {
      const bill = await create(['Milk', 'Bread', 'Apples']);
      const id = (name: string): string =>
        defined(bill.items.find((i) => i.raw_name === name)).id;

      const updated = await crud().updateBill(bill.id, householdId, {
        items: [
          { ...item('Milk'), id: id('Milk') },
          { ...item('Apples'), id: id('Apples') },
          item('Soap'),
        ],
      });

      const expected = ['Milk', 'Apples', 'Soap'];
      expect(names(updated.items)).toEqual(expected);
      await expectOrder(bill.id, expected);
    });

    it('an update can reorder lines and keeps the total', async () => {
      const bill = await create(['Milk', 'Bread', 'Apples']);
      const expected = ['Apples', 'Milk', 'Bread'];

      const updated = await crud().updateBill(bill.id, householdId, {
        items: expected.map((name) => ({
          ...item(name),
          id: defined(bill.items.find((i) => i.raw_name === name)).id,
        })),
      });

      expect(names(updated.items)).toEqual(expected);
      expect(updated.total_amount).toBe(3);
      await expectOrder(bill.id, expected);
    });
  });
});
