import { randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { BadRequestException } from '@nestjs/common';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Bill } from '../../entities/bill.entity';
import { BillSubCategory } from '../../entities/bill-sub-category.entity';
import { Market } from '../../entities/market.entity';
import { SubCategory } from '../../entities/sub-category.entity';
import { BillSource } from '../../types/bill-source.enum';
import { BillStatus } from '../../types/bill-status.enum';
import { ExchangeRateService } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import { MarketService } from '../market';
import { BillCrudService } from './bill-crud.service';
import { BillDuplicatesService } from './bill-duplicates.service';
import { BillConversionService } from './household-conversion';
import { UpdateBillDto } from './dto/update-bill.dto';
import { BillDetailResponseDto } from './dto/bill-detail-response.dto';
import { defined } from '../../common/testing/defined';

/** A decimal column as a number: MikroORM reads them back as strings. */
const money = (v: unknown): number => Number(v);

jest.setTimeout(30_000);

// Editing a manual bill through PUT keeps its total and its lines in step
// (HAN-49): the only line follows total_amount, and the shortcut fields
// category_id / sub_category_id / note edit that line without items.
describe('manual bill edit (PostgreSQL)', () => {
  let orm: MikroORM;
  const userId = randomUUID();
  const householdId = randomUUID();
  const food = randomUUID();
  const transport = randomUUID();
  const foodSub0 = randomUUID();
  const foodSub1 = randomUUID();
  const transportSub = randomUUID();

  const sql = (query: string, params: unknown[] = []): Promise<unknown> =>
    orm.em.getConnection().execute(query, params);

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Manual edit', ?, 'x')`,
      [userId, `manual-edit-${userId}@example.com`],
    );
    await sql(
      `insert into households (id, name, created_by, currency) values (?, 'Manual edit', ?, 'EUR')`,
      [householdId, userId],
    );
    for (const [id, name] of [
      [food, 'Food'],
      [transport, 'Transport'],
    ]) {
      await sql(
        `insert into categories (id, name, household_id) values (?, ?, ?)`,
        [id, name, householdId],
      );
    }
    for (const [id, name, category] of [
      [foodSub0, 'Bread', food],
      [foodSub1, 'Milk', food],
      [transportSub, 'Taxi', transport],
    ]) {
      await sql(
        `insert into sub_categories (id, name, category_id) values (?, ?, ?)`,
        [id, name, category],
      );
    }
  });

  afterAll(async () => {
    await sql(
      `delete from bill_sub_categories where bill_id in (select id from bills where household_id = ?)`,
      [householdId],
    );
    await sql('delete from bills where household_id = ?', [householdId]);
    await sql('delete from markets where household_id = ?', [householdId]);
    await sql(
      'delete from sub_categories where category_id in (select id from categories where household_id = ?)',
      [householdId],
    );
    await sql('delete from categories where household_id = ?', [householdId]);
    await sql('delete from households where id = ?', [householdId]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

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

  /**
   * A confirmed bill of amount 10 whose lines (Food › Bread, as the model
   * read it) have `amounts`; returns the bill id and its first line id.
   */
  async function makeBill(
    amounts: number[] = [10],
    source: BillSource = BillSource.MANUAL,
    marketId: string | null = null,
  ): Promise<{ id: string; lineId: string }> {
    const id = randomUUID();
    await sql(
      `insert into bills (id, household_id, bill_date, amount, status, currency, source, market_id)
       values (?, ?, '2026-11-10', 10, ?, 'EUR', ?, ?)`,
      [id, householdId, BillStatus.CONFIRMED, source, marketId],
    );
    const lineIds = amounts.map(() => randomUUID());
    for (const [i, amount] of amounts.entries()) {
      await sql(
        `insert into bill_sub_categories
           (id, bill_id, raw_name, product_count, amount, price_per_unit,
            sub_category_id, category_id, category_confidence, category_reasoning)
         values (?, ?, 'Bread', 1, ?, ?, ?, ?, 0.9, 'Looks like bread.')`,
        [lineIds[i], id, amount, amount, foodSub0, food],
      );
    }
    return { id, lineId: defined(lineIds[0]) };
  }

  async function load(
    id: string,
  ): Promise<{ bill: Bill; lines: BillSubCategory[]; line: BillSubCategory }> {
    const fork = orm.em.fork();
    const bill = await fork.findOneOrFail(Bill, id);
    const lines = await fork.find(
      BillSubCategory,
      { bill: id },
      { orderBy: { amount: 'asc' } },
    );
    return { bill, lines, line: defined(lines[0]) };
  }

  const update = (
    id: string,
    dto: UpdateBillDto,
  ): Promise<BillDetailResponseDto> => crud().updateBill(id, householdId, dto);

  it('moves total_amount into the only line', async () => {
    const { id } = await makeBill();

    const result = await update(id, { total_amount: 7.5 });

    const { line } = await load(id);
    expect(money(line.amount)).toBe(7.5);
    expect(line.price_per_unit).toBeNull();
    expect(result.total_amount).toBe(7.5);
    expect(result.amount_mismatch).toBe(false);
  });

  it('moves the line to another category and drops a sub-category of the old one', async () => {
    const { id } = await makeBill();

    await update(id, { category_id: transport });

    const { line } = await load(id);
    expect(line.category?.id).toBe(transport);
    expect(line.sub_category).toBeNull();
    expect(line.category_confidence).toBeNull();
    expect(line.category_reasoning).toBeNull();
  });

  it('keeps the sub-category when category_id is the current one', async () => {
    const { id } = await makeBill();

    await update(id, { category_id: food });

    const { line } = await load(id);
    expect(line.sub_category?.id).toBe(foodSub0);
    expect(line.category?.id).toBe(food);
    expect(money(line.category_confidence)).toBeCloseTo(0.9);
  });

  it('sets the sub-category and its category from sub_category_id', async () => {
    const { id } = await makeBill();

    const result = await update(id, { sub_category_id: transportSub });

    const { line } = await load(id);
    expect(line.sub_category?.id).toBe(transportSub);
    expect(line.category?.id).toBe(transport);
    expect(result.items[0]?.category?.id).toBe(transport);
  });

  it('drops only the sub-category on sub_category_id null', async () => {
    const { id } = await makeBill();

    await update(id, { sub_category_id: null });

    const { line } = await load(id);
    expect(line.sub_category).toBeNull();
    expect(line.category?.id).toBe(food);
  });

  it('rejects a sub-category outside category_id', async () => {
    const { id } = await makeBill();

    await expect(
      update(id, { category_id: transport, sub_category_id: foodSub1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect((await load(id)).line.category?.id).toBe(food);
  });

  it('writes note into raw_name', async () => {
    const { id } = await makeBill();

    await update(id, { note: 'coffee' });

    expect((await load(id)).line.raw_name).toBe('coffee');
  });

  it('rejects shortcut fields together with items', async () => {
    const { id, lineId } = await makeBill();

    await expect(
      update(id, {
        note: 'coffee',
        items: [
          { id: lineId, category_id: food, product_count: 1, amount: 10 },
        ],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect((await load(id)).line.raw_name).toBe('Bread');
  });

  it('rejects shortcut fields on a photo bill', async () => {
    const { id } = await makeBill([10], BillSource.PHOTO);

    await expect(update(id, { category_id: transport })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect((await load(id)).line.category?.id).toBe(food);
  });

  it('rejects shortcut fields on a manual bill with two lines', async () => {
    const { id } = await makeBill([4, 6]);

    await expect(update(id, { note: 'coffee' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect((await load(id)).lines.map((l) => l.raw_name)).toEqual([
      'Bread',
      'Bread',
    ]);
  });

  it('adds a line through items and recomputes the total', async () => {
    const { id, lineId } = await makeBill();

    const result = await update(id, {
      items: [
        { id: lineId, category_id: food, product_count: 1, amount: 10 },
        { category_id: transport, product_count: 1, amount: 2.5 },
      ],
    });

    const { bill, lines } = await load(id);
    expect(lines).toHaveLength(2);
    expect(money(bill.amount)).toBe(12.5);
    expect(bill.source).toBe(BillSource.MANUAL);
    expect(result.amount_mismatch).toBe(false);
  });

  it('rejects items that do not add up to total_amount', async () => {
    const { id, lineId } = await makeBill();

    await expect(
      update(id, {
        total_amount: 20,
        items: [
          { id: lineId, category_id: food, product_count: 1, amount: 10 },
          { category_id: transport, product_count: 1, amount: 2.5 },
        ],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    const { bill, lines } = await load(id);
    expect(money(bill.amount)).toBe(10);
    expect(lines).toHaveLength(1);
  });

  it('rejects a total that no longer matches two lines', async () => {
    const { id } = await makeBill([4, 6]);

    await expect(update(id, { total_amount: 11 })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(money((await load(id)).bill.amount)).toBe(10);
  });

  it('keeps the total of a mismatched manual bill when items only recategorise', async () => {
    const { id } = await makeBill([4, 4]);
    const { lines } = await load(id);

    const result = await update(id, {
      items: lines.map((l) => ({
        id: l.id,
        category_id: transport,
        product_count: 1,
        amount: money(l.amount),
      })),
    });

    expect(result.total_amount).toBe(10);
    expect(money((await load(id)).bill.amount)).toBe(10);
  });

  it('edits the date of a legacy manual bill with mismatched lines', async () => {
    const { id } = await makeBill([4, 4]);

    const result = await update(id, { bill_date: '2026-06-01' });

    expect(result.bill_date).toBe('2026-06-01');
    expect(result.amount_mismatch).toBe(true);
  });

  it('keeps a photo bill free to mismatch its items', async () => {
    const { id, lineId } = await makeBill([10], BillSource.PHOTO);

    const result = await update(id, {
      total_amount: 20,
      items: [{ id: lineId, category_id: food, product_count: 1, amount: 10 }],
    });

    expect(result.total_amount).toBe(20);
    expect(result.amount_mismatch).toBe(true);
  });

  // The bank gives one amount, as a manual bill has (HAN-73).
  describe('bank bill', () => {
    it('edits the only line', async () => {
      const { id } = await makeBill([10], BillSource.BANK);

      await crud().updateBill(id, householdId, { category_id: transport });

      const { line } = await load(id);
      expect(line.category?.id).toBe(transport);
      expect(line.sub_category).toBeNull();
      expect(line.category_confidence).toBeNull();
    });

    it('rejects shortcut fields with two lines', async () => {
      const { id } = await makeBill([4, 6], BillSource.BANK);

      await expect(
        crud().updateBill(id, householdId, { category_id: transport }),
      ).rejects.toThrow(BadRequestException);

      const { lines } = await load(id);
      expect(lines.map((l) => l.category?.id)).toEqual([food, food]);
    });

    it('leaves the line when the total changes', async () => {
      const { id } = await makeBill([10], BillSource.BANK);

      await crud().updateBill(id, householdId, { total_amount: 12 });

      const { bill, line } = await load(id);
      expect(money(bill.amount)).toBe(12);
      expect(money(line.amount)).toBe(10);
    });
  });

  // remember_category: the market's future bank expenses (HAN-73).
  describe('remember_category', () => {
    let linella = '';

    beforeEach(async () => {
      await sql(
        'update markets set deleted_at = now() where household_id = ? and deleted_at is null',
        [householdId],
      );
      linella = randomUUID();
      await sql(
        `insert into markets (id, name, household_id) values (?, 'Linella', ?)`,
        [linella, householdId],
      );
    });

    const ruleOf = async (market: string): Promise<unknown[]> => {
      const [row] = (await sql(
        'select category_id, sub_category_id, category_source from markets where id = ?',
        [market],
      )) as Record<string, unknown>[];
      return Object.values(row ?? {});
    };
    const none = [null, null, null];

    /** A category of this test alone, with one sub-category. */
    const addCategory = async (): Promise<{ id: string; sub: string }> => {
      const [id, sub] = [randomUUID(), randomUUID()];
      await sql(
        `insert into categories (id, name, household_id) values (?, ?, ?)`,
        [id, `Own ${id}`, householdId],
      );
      await sql(
        `insert into sub_categories (id, name, category_id) values (?, 'Own', ?)`,
        [sub, id],
      );
      return { id, sub };
    };
    const setLine = (
      lineId: string,
      category: string | null,
      sub: string | null,
    ): Promise<unknown> =>
      sql(
        'update bill_sub_categories set category_id = ?, sub_category_id = ? where id = ?',
        [category, sub, lineId],
      );
    const bankBill = (): Promise<{ id: string; lineId: string }> =>
      makeBill([10], BillSource.BANK, linella);

    it('remembers the new category', async () => {
      const { id } = await bankBill();

      await crud().updateBill(id, householdId, {
        category_id: transport,
        remember_category: true,
      });

      expect(await ruleOf(linella)).toEqual([transport, null, 'user']);
    });

    it('remembers the category as it is', async () => {
      const { id } = await bankBill();

      await crud().updateBill(id, householdId, { remember_category: true });

      expect(await ruleOf(linella)).toEqual([food, foodSub0, 'user']);
    });

    it('remembers a category sent in items', async () => {
      const { id, lineId } = await bankBill();

      await crud().updateBill(id, householdId, {
        items: [
          {
            id: lineId,
            raw_name: 'Milk',
            product_count: 1,
            amount: 10,
            sub_category_id: foodSub1,
          },
        ],
        remember_category: true,
      });

      expect(await ruleOf(linella)).toEqual([food, foodSub1, 'user']);
    });

    it.each([undefined, false])('remembers nothing on %s', async (flag) => {
      const { id } = await bankBill();

      await crud().updateBill(id, householdId, {
        category_id: transport,
        ...(flag === undefined ? {} : { remember_category: flag }),
      });

      expect((await load(id)).line.category?.id).toBe(transport);
      expect(await ruleOf(linella)).toEqual(none);
    });

    it('remembers for the market the bill gets', async () => {
      const { id } = await bankBill();

      const updated = await crud().updateBill(id, householdId, {
        new_market: { name: 'Bemol' },
        remember_category: true,
      });

      expect(await ruleOf(defined(updated.market?.id))).toEqual([
        food,
        foodSub0,
        'user',
      ]);
      expect(updated.market?.name).toBe('Bemol');
      expect(await ruleOf(linella)).toEqual(none);
    });

    it('remembers the category without a deleted sub-category', async () => {
      const own = await addCategory();
      const { id, lineId } = await bankBill();
      await setLine(lineId, own.id, own.sub);
      await sql('update sub_categories set deleted_at = now() where id = ?', [
        own.sub,
      ]);

      await crud().updateBill(id, householdId, { remember_category: true });

      expect(await ruleOf(linella)).toEqual([own.id, null, 'user']);
    });

    it.each<[string, () => Promise<{ id: string }>, string]>([
      [
        'a photo bill',
        () => makeBill([10], BillSource.PHOTO, linella),
        'bank bill',
      ],
      [
        'a manual bill',
        () => makeBill([10], BillSource.MANUAL, linella),
        'bank bill',
      ],
      [
        'two lines',
        () => makeBill([4, 6], BillSource.BANK, linella),
        'one line',
      ],
      ['no market', () => makeBill([10], BillSource.BANK), 'market'],
      [
        'a deleted market',
        async () => {
          const bill = await bankBill();
          await sql('update markets set deleted_at = now() where id = ?', [
            linella,
          ]);
          return bill;
        },
        'is deleted',
      ],
      [
        'a line without a category',
        async () => {
          const bill = await bankBill();
          await setLine(bill.lineId, null, null);
          return bill;
        },
        'category',
      ],
      [
        'a line with a deleted category',
        async () => {
          const own = await addCategory();
          const bill = await bankBill();
          await setLine(bill.lineId, own.id, own.sub);
          await sql('update categories set deleted_at = now() where id = ?', [
            own.id,
          ]);
          return bill;
        },
        'is deleted',
      ],
    ])('refuses to remember with %s', async (_name, make, message) => {
      const { id } = await make();

      const edit = crud().updateBill(id, householdId, {
        remember_category: true,
      });

      await expect(edit).rejects.toThrow(BadRequestException);
      await expect(edit).rejects.toThrow(message);
      expect(await ruleOf(linella)).toEqual(none);
    });

    it('keeps the bill when it refuses to remember', async () => {
      const { id } = await bankBill();

      await expect(
        crud().updateBill(id, householdId, {
          total_amount: 99,
          market_id: null,
          category_id: transport,
          remember_category: true,
        }),
      ).rejects.toThrow(BadRequestException);

      const { bill, line } = await load(id);
      expect(money(bill.amount)).toBe(10);
      expect(bill.market?.id).toBe(linella);
      expect(line.category?.id).toBe(food);
      expect(await ruleOf(linella)).toEqual(none);
    });
  });
});
