import { createHash, randomUUID } from 'node:crypto';
import { HttpException, Logger } from '@nestjs/common';
import { DriverException } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { defined } from '../../common/testing/defined';
import { Market } from '../../entities/market.entity';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { MarketCategorySource } from '../../types/market-category-source.enum';
import { type AiGatewayService, NoCapableProviderError } from '../ai-gateway';
import { BankBillService, BankLinkService } from '../bill';
import { BillDuplicatesService } from '../bill/testing';
import { ExchangeRateService } from '../exchange-rate';
import { StubProvider } from '../exchange-rate/testing';
import { MarketService } from '../market';
import { BankImportCategorizeService } from './bank-import-categorize.service';
import { BankImportConfirmService } from './bank-import-confirm.service';
import { BankImportPreviewService } from './bank-import-preview.service';
import { BankImportService } from './bank-import.service';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';
import { ConfirmPlanner } from './confirm-planner.service';
import { ConfirmWriter } from './confirm-writer.service';
import type {
  BankImportPreviewDto,
  PreviewRowDto,
} from './dto/bank-import-preview.dto';
import { ShopCategorizeTask } from './shop-categorize.task';
import { ShopCategorizer } from './shop-categorizer.service';

type Row = Record<string, unknown>;
type Input = Parameters<ShopCategorizeTask['buildRequest']>[0];
type Output = Awaited<
  ReturnType<
    typeof AiGatewayService.prototype.run<Input, { answers: number[][] }>
  >
>;
/** The number of a category in the input, and the confidence in percent. */
type Choice = (input: Input) => [number, number] | undefined;

jest.setTimeout(30_000);

const SHOPS = [
  'Alpha',
  'Bravo',
  'Charlie',
  'Delta',
  'Echo',
  'Foxtrot',
  'Golf',
  'Kilo',
  'Lima',
];

const letters = 'abcdefghijklmnopqrstuvwxyz';
/** 301 shops of one row, all names different and without a number. */
const MANY = Array.from({ length: 301 }, (_, i) => ({
  raw_merchant: `Zq${letters.charAt(Math.floor(i / 26))}${letters.charAt(i % 26)}`,
}));

// One AI call for the new shops of a statement (HAN-79). The service opens its
// own transactions, so the data is committed and removed after each test.
describe('BankImportCategorizeService (PostgreSQL)', () => {
  let orm: MikroORM;
  let markets: MarketService;
  let confirmations: BankImportConfirmService;
  let service: BankImportCategorizeService;
  const run = jest.fn<
    Promise<Output>,
    [ShopCategorizeTask, Input, { userId: string; householdId: string }]
  >();
  const userId = randomUUID();
  let householdId = '';
  let otherId = '';
  let food = '';
  let bread = '';
  let home = '';

  const sql = (query: string, params: unknown[] = []): Promise<Row[]> =>
    orm.em.getConnection().execute<Row[]>(query, params);

  const insert = async (table: string, row: Row): Promise<string> => {
    const values = { id: randomUUID(), ...row };
    const columns = Object.keys(values);
    await sql(
      `insert into ${table} (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`,
      Object.values(values),
    );
    return values.id;
  };

  const randomSha = (): string =>
    createHash('sha256').update(randomUUID()).digest('hex');

  const statement = async (rows: Row[], over: Row = {}): Promise<string> => {
    const household_id = over['household_id'] ?? householdId;
    const id = await insert('bank_imports', {
      household_id,
      bank: 'maib',
      format: 'pdf',
      file_sha256: randomSha(),
      status: 'pending',
      ...over,
    });
    for (const [row_index, row] of rows.entries()) {
      await insert('bank_transactions', {
        import_id: id,
        household_id,
        row_index,
        operation_date: '2026-06-05',
        amount: '-55.69',
        currency: 'MDL',
        raw_merchant: 'LINELLA 222',
        fingerprint: randomSha(),
        type: 'expense',
        ...row,
      });
    }
    return id;
  };

  const categorize = (importId: string): Promise<BankImportPreviewDto> =>
    service.categorize({ householdId, userId, importId });

  const confirm = (importId: string): Promise<unknown> =>
    confirmations.confirm({ householdId, userId, importId, decisions: [] });

  const unasked = async (importId: string): Promise<number> =>
    (
      await new BankImportPreviewService(
        orm.em,
        markets,
        new BankLinkService(new BillDuplicatesService(orm.em)),
      ).get(householdId, importId)
    ).unasked_shops;

  /** Answers about the shops by name; `otherwise` about the rest. */
  const answer = (
    choices: Record<string, Choice>,
    otherwise: Choice = () => undefined,
  ): void => {
    run.mockImplementation((_task, input) =>
      Promise.resolve(answerTo(input, choices, otherwise)),
    );
  };

  const answerTo = (
    input: Input,
    choices: Record<string, Choice>,
    otherwise: Choice = () => undefined,
  ): Output => ({
    requestId: 'request',
    data: {
      answers: input.shops.flatMap(({ n, name }) => {
        const choice = (choices[name] ?? otherwise)(input);
        return choice ? [[n, ...choice]] : [];
      }),
    },
  });

  const inFood: Choice = ({ categories }) => [
    defined(categories.find(({ category }) => category === 'Food')).n,
    90,
  ];
  const inBread: Choice = ({ subcategories }) => [
    defined(subcategories.find(({ sub }) => sub === 'Bread')).n,
    80,
  ];
  const unsure: Choice = (input) => [input.categories.length, 40];

  /** What each new row is shown with, by its shop. */
  const categoriesOf = (
    preview: BankImportPreviewDto,
  ): [string, PreviewRowDto['category']][] =>
    preview.groups.new.rows.map(({ merchant, category }) => [
      merchant,
      category,
    ]);

  const suggested = (
    category_id: string,
    confidence: number,
    sub_category_id: string | null = null,
  ): PreviewRowDto['category'] => ({
    category_id,
    sub_category_id,
    source: MarketCategorySource.AI,
    confidence,
  });

  const confidences = async (importId: string): Promise<unknown[]> =>
    (
      await sql(
        `select category_confidence::float as c from bank_transactions
         where import_id = ? order by row_index`,
        [importId],
      )
    ).map((row) => row['c']);

  const rule = (name: string, category_source: string): Promise<string> =>
    insert('markets', {
      household_id: householdId,
      name,
      category_id: home,
      category_source,
      category_set_at: '2026-06-01T00:00:00Z',
    });

  const refusalOf = async (action: Promise<unknown>): Promise<unknown> => {
    const err: unknown = await action.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).cause).toBeUndefined();
    return (err as HttpException).getResponse();
  };

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    await sql(
      `insert into users (id, first_name, email, password) values (?, 'Ask', ?, 'x')`,
      [userId, `bank-categorize-${userId}@example.com`],
    );
  });

  beforeEach(async () => {
    run.mockReset();
    const household = { name: 'Bank', created_by: userId, currency: 'MDL' };
    householdId = await insert('households', household);
    otherId = await insert('households', household);
    const household_id = householdId;
    food = await insert('categories', { household_id, name: 'Food' });
    home = await insert('categories', { household_id, name: 'Home' });
    bread = await insert('sub_categories', {
      category_id: food,
      name: 'Bread',
    });
    const em = orm.em.fork();
    markets = new MarketService(em.getRepository(Market), em);
    const links = new BankLinkService(new BillDuplicatesService(em));
    const bills = new BankBillService(
      markets,
      new ExchangeRateService(em, new StubProvider('TEST-CATEGORIZE')),
    );
    confirmations = new BankImportConfirmService(
      orm.em,
      bills,
      new ConfirmPlanner(new BankTransactionDedupService(), markets, links),
      new ConfirmWriter(bills, markets, links),
    );
    service = new BankImportCategorizeService(
      orm.em,
      markets,
      new BankImportPreviewService(
        orm.em,
        markets,
        new BankLinkService(new BillDuplicatesService(orm.em)),
      ),
      new ShopCategorizer(
        { run } as unknown as AiGatewayService,
        new ShopCategorizeTask(),
      ),
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const id of [householdId, otherId]) {
      await sql('delete from bank_imports where household_id = ?', [id]);
      await sql('delete from bills where household_id = ?', [id]);
      await sql('delete from markets where household_id = ?', [id]);
      await sql(
        `delete from sub_categories where category_id in
           (select id from categories where household_id = ?)`,
        [id],
      );
      await sql('delete from households where id = ?', [id]);
    }
  });

  afterAll(async () => {
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  it('asks once for all new shops', async () => {
    const household_id = householdId;
    const deleted_at = new Date();
    await insert('categories', { household_id, name: 'Old', deleted_at });
    await insert('sub_categories', {
      category_id: food,
      name: 'Gone',
      deleted_at,
    });
    const id = await statement([
      { raw_merchant: 'LINELLA 222' },
      ...SHOPS.map((raw_merchant) => ({ raw_merchant })),
      { raw_merchant: 'LINELLA 35' },
      {
        raw_merchant: 'P2P IVAN',
        amount: '-100.00',
        type: 'transfer',
        status: 'skipped',
      },
    ]);
    answer({ Linella: inBread }, inFood);

    const preview = await categorize(id);

    expect(run).toHaveBeenCalledTimes(1);
    const [, input, options] = defined(run.mock.calls[0]);
    expect(options).toEqual({ userId, householdId });
    expect(input).toEqual({
      shops: ['Linella', ...SHOPS].map((name, i) => ({ n: i + 1, name })),
      subcategories: [{ n: 1, category: 'Food', sub: 'Bread' }],
      categories: [
        { n: 2, category: 'Food' },
        { n: 3, category: 'Home' },
      ],
    });
    expect(categoriesOf(preview)).toEqual([
      ['Linella', suggested(food, 0.8, bread)],
      ...SHOPS.map((name) => [name, suggested(food, 0.9)]),
      ['Linella', suggested(food, 0.8, bread)],
    ]);
    expect(preview.unasked_shops).toBe(0);
  });

  it('asks nothing again', async () => {
    const id = await statement(
      ['Alpha', 'Bravo', 'Charlie'].map((raw_merchant) => ({ raw_merchant })),
    );
    answer({ Alpha: inFood, Bravo: unsure });

    const first = await categorize(id);
    expect(first.unasked_shops).toBe(0);
    expect(categoriesOf(first)).toEqual([
      ['Alpha', suggested(food, 0.9)],
      ['Bravo', null],
      ['Charlie', null],
    ]);
    expect(await confidences(id)).toEqual([0.9, 0.4, 0]);

    expect(await categorize(id)).toEqual(first);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('writes to every row of a shop, found again too', async () => {
    const id = await statement([{}, { status: 'already_imported' }]);
    answer({ Linella: inFood });
    await categorize(id);
    expect(await confidences(id)).toEqual([0.9, 0.9]);
  });

  it('asks nothing when every shop has a category', async () => {
    await rule('Alpha', 'user');
    await rule('Bravo', 'ai');
    const id = await statement([
      { raw_merchant: 'Alpha' },
      { raw_merchant: 'Bravo' },
    ]);
    expect((await categorize(id)).id).toBe(id);
    expect(run).not.toHaveBeenCalled();
  });

  it('asks nothing without categories', async () => {
    await sql(
      'update categories set deleted_at = now() where household_id = ?',
      [householdId],
    );
    const id = await statement([{}]);
    expect((await categorize(id)).unasked_shops).toBe(0);
    expect(run).not.toHaveBeenCalled();
    expect(await confidences(id)).toEqual([null]);
  });

  it('asks the next shops when called again', async () => {
    const id = await statement(MANY);
    answer({}, inFood);
    expect(await unasked(id)).toBe(301);

    expect((await categorize(id)).unasked_shops).toBe(1);
    const all = await confidences(id);
    expect(all.at(-1)).toBeNull();
    expect(all.filter((c) => c === 0.9)).toHaveLength(300);

    expect((await categorize(id)).unasked_shops).toBe(0);
    await categorize(id);
    const asked = run.mock.calls.map(([, { shops }]) =>
      shops.map(({ name }) => name),
    );
    expect(asked.map((names) => names.length)).toEqual([300, 1]);
    expect(new Set(asked.flat()).size).toBe(301);
  });

  it('asks one batch when called twice at once', async () => {
    const id = await statement(MANY);
    answer({}, inFood);
    const both = await Promise.all([categorize(id), categorize(id)]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[1].shops).toHaveLength(300);
    expect(both.map(({ unasked_shops }) => unasked_shops)).toEqual([1, 1]);
  });

  it('asks once when called twice at once', async () => {
    const id = await statement([{}]);
    run.mockRejectedValueOnce(new Error('AI is down'));
    const failed = await Promise.allSettled([categorize(id), categorize(id)]);
    expect(failed.map(({ status }) => status)).toEqual([
      'rejected',
      'rejected',
    ]);
    expect(run).toHaveBeenCalledTimes(1);

    answer({ Linella: inFood });
    const [one, two] = await Promise.all([categorize(id), categorize(id)]);
    expect(one).toEqual(two);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('writes nothing when the AI fails', async () => {
    const id = await statement([{}]);
    const failure = new NoCapableProviderError('task');
    run.mockRejectedValue(failure);
    await expect(categorize(id)).rejects.toBe(failure);
    expect(await confidences(id)).toEqual([null]);
    expect(await unasked(id)).toBe(1);
    await expect(confirm(id)).resolves.toMatchObject({ status: 'confirmed' });
  });

  /** The AI answers after `work` is done. */
  const answerAfter = (work: () => Promise<unknown>): void => {
    run.mockImplementation(async (_task, input) => {
      await work();
      return answerTo(input, { Linella: inFood });
    });
  };

  it('drops the answer of an import cancelled meanwhile', async () => {
    const id = await statement([{}]);
    answerAfter(() => new BankImportService(orm.em).cancel(householdId, id));
    expect(await refusalOf(categorize(id))).toMatchObject({
      statusCode: 409,
      reason: 'not_pending',
      status: 'cancelled',
    });
    expect(await confidences(id)).toEqual([]);
  });

  it('drops the answer of an import confirmed meanwhile', async () => {
    const id = await statement([{}]);
    answerAfter(() => confirm(id));
    expect(await refusalOf(categorize(id))).toMatchObject({
      statusCode: 409,
      reason: 'not_pending',
      status: 'confirmed',
    });
    expect(await confidences(id)).toEqual([null]);
    expect(
      await sql(
        `select l.category_id, m.category_id as rule from bills b
         join bill_sub_categories l on l.bill_id = b.id
         join markets m on m.id = b.market_id where b.household_id = ?`,
        [householdId],
      ),
    ).toEqual([{ category_id: null, rule: null }]);
  });

  it('keeps the first of two answers', async () => {
    const id = await statement([{}]);
    answerAfter(() =>
      sql(
        `update bank_transactions set category_id = ?, category_confidence = 0.7
         where import_id = ?`,
        [home, id],
      ),
    );
    expect(categoriesOf(await categorize(id))).toEqual([
      ['Linella', suggested(home, 0.7)],
    ]);
  });

  it("shows the user's choice made meanwhile", async () => {
    const id = await statement([{}]);
    answerAfter(() => rule('Linella', 'user'));
    expect(categoriesOf(await categorize(id))).toEqual([
      [
        'Linella',
        {
          category_id: home,
          sub_category_id: null,
          source: 'user',
          confidence: null,
        },
      ],
    ]);
  });

  it('shows no suggestion of a category deleted meanwhile', async () => {
    const id = await statement([{}]);
    answerAfter(() =>
      sql('update categories set deleted_at = now() where id = ?', [food]),
    );
    expect(categoriesOf(await categorize(id))).toEqual([['Linella', null]]);
  });

  it('does not find an import of another household or none', async () => {
    const theirs = await statement([{}], { household_id: otherId });
    for (const id of [theirs, randomUUID()]) {
      expect(await refusalOf(categorize(id))).toMatchObject({
        statusCode: 404,
      });
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('does not join the call of another household', async () => {
    const id = await statement([{}]);
    answer({ Linella: inFood });
    const mine = categorize(id);
    const theirs = service.categorize({
      householdId: otherId,
      userId,
      importId: id,
    });
    expect(await refusalOf(theirs)).toMatchObject({ statusCode: 404 });
    await mine;
  });

  it.each([
    { status: 'processing', bank: null },
    { status: 'failed', bank: null, error_code: 'unsupported_file' },
    { status: 'cancelled' },
    { status: 'confirmed', confirmed_at: '2026-12-01T10:00:00Z' },
  ])('does not ask for $status', async (over) => {
    const id = await statement([], over);
    expect(await refusalOf(categorize(id))).toMatchObject({
      statusCode: 409,
      reason: 'not_pending',
      status: over.status,
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps the bank's text out of logs", async () => {
    const logged = (['log', 'warn', 'error', 'debug'] as const).map((level) =>
      jest.spyOn(Logger.prototype, level).mockReturnValue(),
    );
    jest
      .spyOn(markets, 'findByNames')
      .mockRejectedValue(new DriverException(new Error('LINELLA 222')));
    const id = await statement([{}]);

    const body = await refusalOf(categorize(id));

    expect(body).toMatchObject({ statusCode: 500 });
    expect(JSON.stringify(body)).not.toContain('LINELLA');
    const lines = JSON.stringify(logged.flatMap(({ mock }) => mock.calls));
    expect(lines).toContain('DriverException');
    expect(lines).not.toContain('LINELLA');
  });
});
