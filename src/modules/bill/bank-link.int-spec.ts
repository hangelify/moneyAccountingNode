import { createHash, randomUUID } from 'node:crypto';
import { MikroORM } from '@mikro-orm/postgresql';
import { createMikroOrmConfig } from '../../mikro-orm.config';
import { Currency } from '../../types/currency.enum';
import type { ChargeToMatch } from './bank-bill-assign';
import { BankLinkService } from './bank-link.service';
import { BillDuplicatesService } from './bill-duplicates.service';

jest.setTimeout(30_000);

type Row = Record<string, unknown>;

const newHash = (): string =>
  createHash('sha256').update(randomUUID()).digest('hex');

const charge = (over: Partial<ChargeToMatch> = {}): ChargeToMatch => ({
  id: randomUUID(),
  amount: '-55.69',
  currency: Currency.MDL,
  operation_date: '2026-06-05',
  booking_date: '2026-06-07',
  raw_merchant: 'LINELLA 222',
  ...over,
});

// Which bills of a household a statement row may be linked to (HAN-80).
describe('BankLinkService (PostgreSQL)', () => {
  let orm: MikroORM;
  let service: BankLinkService;
  const userId = randomUUID();
  const other = randomUUID();
  let household = '';
  let linella = '';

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

  const addHousehold = (id: string): Promise<string> =>
    insert('households', {
      id,
      name: 'Links',
      created_by: userId,
      currency: 'MDL',
    });

  const addBill = (row: Row = {}): Promise<string> =>
    insert('bills', {
      household_id: household,
      market_id: linella,
      created_by_user_id: userId,
      amount: '55.69',
      currency: 'MDL',
      bill_date: '2026-06-05',
      status: 'confirmed',
      source: 'photo',
      ...row,
    });

  /** An operation on a bill, in a confirmed statement. */
  const addOperation = async (
    bill_id: string,
    status: string,
    household_id = household,
  ): Promise<void> => {
    const import_id = await insert('bank_imports', {
      household_id,
      bank: 'maib',
      format: 'pdf',
      file_sha256: newHash(),
      status: 'confirmed',
      confirmed_at: '2026-12-24T10:00:00Z',
    });
    await insert('bank_transactions', {
      import_id,
      household_id,
      row_index: 0,
      operation_date: '2026-06-05',
      amount: '-55.69',
      currency: 'MDL',
      raw_merchant: 'LINELLA 222',
      fingerprint: newHash(),
      type: 'expense',
      status,
      bill_id,
    });
  };

  const matchedBills = async (
    charges: ChargeToMatch[] = [charge()],
  ): Promise<string[]> =>
    [...(await service.findMatches(orm.em, household, charges)).values()].map(
      ({ bill }) => bill.id,
    );

  beforeAll(async () => {
    orm = await MikroORM.init(createMikroOrmConfig());
    service = new BankLinkService(new BillDuplicatesService(orm.em));
    await insert('users', {
      id: userId,
      first_name: 'Ana',
      email: `links-${userId}@example.com`,
      password: 'x',
    });
    await addHousehold(other);
  });

  beforeEach(async () => {
    household = await addHousehold(randomUUID());
    linella = await insert('markets', {
      household_id: household,
      name: 'Linella',
    });
  });

  afterAll(async () => {
    const own =
      'household_id in (select id from households where created_by = ?)';
    await sql(`delete from bank_imports where ${own}`, [userId]);
    await sql(
      `delete from bills where ${own} and duplicate_of_id is not null`,
      [userId],
    );
    await sql(`delete from bills where ${own}`, [userId]);
    await sql(`delete from markets where ${own}`, [userId]);
    await sql('delete from households where created_by = ?', [userId]);
    await sql('delete from users where id = ?', [userId]);
    await orm.close(true);
  });

  it('finds photo and manual bills', async () => {
    const photo = await addBill();
    const manual = await addBill({
      source: 'manual',
      amount: '7.00',
      market_id: null,
      market_name_raw: 'KFC',
      created_by_user_id: null,
    });
    const [one, two] = [charge(), charge({ amount: '-7.00' })];

    expect(await service.findMatches(orm.em, household, [one, two])).toEqual(
      new Map([
        [
          one.id,
          {
            level: 'strong',
            reasons: ['same_amount', 'same_market'],
            bill: {
              id: photo,
              amount: 55.69,
              currency: 'MDL',
              bill_date: '2026-06-05',
              market_id: linella,
              market_name: 'Linella',
              source: 'photo',
              created_by_name: 'Ana',
            },
          },
        ],
        [
          two.id,
          {
            level: 'weak',
            reasons: ['same_amount', 'other_market'],
            bill: {
              id: manual,
              amount: 7,
              currency: 'MDL',
              bill_date: '2026-06-05',
              market_id: null,
              market_name: 'KFC',
              source: 'manual',
              created_by_name: null,
            },
          },
        ],
      ]),
    );
  });

  it.each<[string, () => Promise<unknown>]>([
    ['deleted', () => addBill({ deleted_at: '2026-06-10T10:00:00Z' })],
    ['a draft', () => addBill({ status: 'draft' })],
    [
      'failed',
      () => addBill({ status: 'failed', parse_error_code: 'ai_failed' }),
    ],
    [
      'a duplicate',
      async () => {
        const original = await addBill({ amount: '1.00' });
        await addBill({ status: 'duplicate', duplicate_of_id: original });
      },
    ],
    [
      "another household's",
      () => addBill({ household_id: other, market_id: null }),
    ],
    ['from a bank', () => addBill({ source: 'bank' })],
    [
      'a bill made from an operation',
      async () => addOperation(await addBill(), 'created'),
    ],
    [
      'linked to an operation',
      async () => addOperation(await addBill(), 'linked'),
    ],
    [
      'linked through its duplicate',
      async () => {
        const original = await addBill();
        const duplicate = await addBill({
          status: 'duplicate',
          duplicate_of_id: original,
          source: 'bank',
        });
        await addOperation(duplicate, 'created');
      },
    ],
    [
      "linked by another household's statement",
      async () => addOperation(await addBill(), 'linked', other),
    ],
  ])('leaves out a bill that is %s', async (_name, prepare) => {
    await prepare();
    expect(await matchedBills()).toEqual([]);
  });

  it('takes a bill whose operation was let go', async () => {
    const bill = await addBill();
    await addOperation(bill, 'skipped_by_user');
    const duplicate = await addBill({
      status: 'duplicate',
      duplicate_of_id: bill,
      deleted_at: '2026-06-10T10:00:00Z',
    });
    await addOperation(duplicate, 'linked');
    expect(await matchedBills()).toEqual([bill]);
  });

  it('reads the days a match may have', async () => {
    const charges = [
      charge(),
      charge({ operation_date: '2026-06-10', booking_date: '2026-06-12' }),
      charge({ operation_date: '2026-06-11', booking_date: null }),
    ];
    const first = await addBill({ bill_date: '2026-06-04' });
    const last = await addBill({ bill_date: '2026-06-13' });
    await addBill({ bill_date: '2026-06-03' });
    await addBill({ bill_date: '2026-06-14' });
    expect((await matchedBills(charges)).toSorted()).toEqual(
      [first, last].toSorted(),
    );
  });

  it.each([
    [0, 0],
    [1, 1],
    [50, 1],
  ])('for %i charges asks %i times', async (count, queries) => {
    const execute = jest.spyOn(orm.em.getConnection(), 'execute');
    try {
      await matchedBills(Array.from({ length: count }, () => charge()));
      expect(execute).toHaveBeenCalledTimes(queries);
    } finally {
      execute.mockRestore();
    }
  });
});
