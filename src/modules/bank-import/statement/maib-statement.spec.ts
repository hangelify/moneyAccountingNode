import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PdfText, PdfTextItem } from '../../../common/utils/pdf-text';
import { BankCode } from '../../../types/bank-code.enum';
import { BankTransactionType } from '../../../types/bank-transaction-type.enum';
import { classifyOperation } from '../operation-type';
import { isMaibStatement, parseMaibStatement } from './maib-statement';
import type { ParsedOperation, ParsedStatement } from './parsed-statement';

const FIXTURES = join(
  __dirname,
  '../../../../test/fixtures/bank-statements/maib',
);
const JUNE = '2026-06-01_2026-11-30';
const DECEMBER = '2026-12-01_2026-12-13';
/** A charge of 2 510.03 MDL on page 2 of the December statement. */
const SHOP = 'ZAKAZ EXPRESS 21';

/** A fresh copy each time: tests edit it. */
const load = (period: string): PdfText =>
  JSON.parse(readFileSync(join(FIXTURES, `${period}.json`), 'utf8')) as PdfText;

function parse(text: PdfText): ParsedStatement {
  const statement = parseMaibStatement(text);
  if (!statement) throw new Error('the statement was not read');
  return statement;
}

const allItems = (text: PdfText): PdfTextItem[] =>
  text.pages.flatMap(({ items }) => items);

function find(text: PdfText, s: string): PdfTextItem {
  const item = allItems(text).find((candidate) => candidate.s === s);
  if (!item) throw new Error(`no item ${s}`);
  return item;
}

function keep(text: PdfText, wanted: (item: PdfTextItem) => boolean): void {
  for (const page of text.pages) page.items = page.items.filter(wanted);
}

/** The item of `description`'s line whose left or right edge is at `edge`. */
function cell(text: PdfText, description: string, edge: number): PdfTextItem {
  const anchor = find(text, description);
  const page = text.pages.find(({ items }) => items.includes(anchor));
  const item = page?.items.find(
    ({ x, y, w }) =>
      y === anchor.y && (Math.abs(x - edge) < 1 || Math.abs(x + w - edge) < 1),
  );
  if (!item) throw new Error(`no cell at ${String(edge)}`);
  return item;
}

/** Puts the text where the column ends: `edge` is the right one. */
function setNumber(
  text: PdfText,
  description: string,
  edge: number,
  s: string,
): void {
  Object.assign(cell(text, description, edge), { x: edge - 50, w: 50, s });
}

const remove = (text: PdfText, gone: PdfTextItem): void => {
  keep(text, (item) => item !== gone);
};

const cents = (amount: string): bigint => BigInt(amount.replace('.', ''));

function sums({ operations }: ParsedStatement): Record<string, bigint> {
  const total = { out: 0n, in: 0n, fee: 0n };
  for (const { amount, fee } of operations) {
    if (amount.startsWith('-')) total.out -= cents(amount);
    else total.in += cents(amount);
    total.fee += cents(fee ?? '0');
  }
  return total;
}

const byMerchant = (
  { operations }: ParsedStatement,
  start: string,
): ParsedOperation | undefined =>
  operations.find(({ raw_merchant }) => raw_merchant.startsWith(start));

describe('parseMaibStatement: fixtures', () => {
  it.each([
    [JUNE, 420, 366, { out: 26604657n, in: 26604365n, fee: 500n }],
    [DECEMBER, 33, 24, { out: 2693260n, in: 3313900n, fee: 0n }],
  ])('reads every operation of %s', (period, count, expenses, total) => {
    const statement = parse(load(period));

    expect(statement.bank).toBe('maib');
    expect(statement.format).toBe('pdf');
    expect(statement.warnings).toEqual([]);
    expect(statement.operations).toHaveLength(count);
    expect(sums(statement)).toEqual(total);
    const spending = statement.operations.filter(
      (row) =>
        classifyOperation(BankCode.MAIB, row) === BankTransactionType.EXPENSE,
    );
    expect(spending).toHaveLength(expenses);
  });

  it('reads money received', () => {
    expect(parse(load(JUNE)).operations[0]).toEqual({
      account_mask: '0001',
      operation_date: '2026-06-02',
      booking_date: '2026-06-02',
      amount: '10000.00',
      currency: 'MDL',
      original_amount: null,
      original_currency: null,
      fee: null,
      balance_after: '10024.92',
      raw_merchant: 'A2A de intrare pe cardul 539702***0000',
    });
  });

  it('reads a purchase in another currency', () => {
    const rewe = parse(load(JUNE)).operations.find(
      ({ amount }) => amount === '-831.16',
    );
    expect(rewe).toMatchObject({
      raw_merchant: 'REWE Markt GmbH-Zw',
      account_mask: '0000',
      currency: 'MDL',
      original_amount: '-40.70',
      original_currency: 'EUR',
    });
  });

  it('reads a withdrawal with a fee', () => {
    expect(byMerchant(parse(load(JUNE)), 'ATM MAIB')).toMatchObject({
      amount: '-5005.00',
      original_amount: '-5000.00',
      original_currency: 'MDL',
      fee: '5.00',
    });
  });

  it('joins a description across pages', () => {
    const transfer = parse(load(JUNE)).operations.find(
      ({ operation_date, amount }) =>
        operation_date === '2026-11-11' && amount === '3166.00',
    );
    expect(transfer?.raw_merchant).toBe(
      'A2A de intrare pe cardul 539702***0000',
    );
  });

  it('leaves out rows in processing', () => {
    const { operations } = parse(load(DECEMBER));
    expect(operations.map(({ amount }) => amount)).not.toContain('-23.99');
  });

  it("keeps the holder's name and the account number out", () => {
    const { operations } = parse(load(JUNE));
    const rest = operations.map((row) => ({ ...row, raw_merchant: '' }));
    expect(JSON.stringify(operations)).not.toContain('ION P');
    expect(JSON.stringify(rest)).not.toContain('10000000001');
  });
});

describe('parseMaibStatement: damaged statements', () => {
  it('reports a charge without its amount and the total it breaks', () => {
    const text = load(DECEMBER);
    remove(text, cell(text, SHOP, 380));
    const { operations, warnings } = parse(text);

    expect(operations).toHaveLength(32);
    expect(warnings).toEqual([
      {
        kind: 'unread_row',
        page: 2,
        text: '2026-12-04 2026-12-05 ZAKAZ EXPRESS 21 -2 510.03 MDL 14 410.87',
      },
      {
        kind: 'total_mismatch',
        total: 'out',
        expected: '26932.60',
        actual: '24422.57',
      },
    ]);
  });

  it.each<[string, (text: PdfText) => void]>([
    [
      'signs that disagree',
      (text) => {
        cell(text, SHOP, 300).s = '2 510.03';
      },
    ],
    [
      'a date that does not exist',
      (text) => {
        cell(text, SHOP, 40).s = '2026-02-30';
      },
    ],
    [
      'a zero amount',
      (text) => {
        cell(text, SHOP, 300).s = '0.00';
        cell(text, SHOP, 380).s = '0.00';
      },
    ],
    [
      'an unknown currency',
      (text) => {
        cell(text, SHOP, 305).s = 'XXX';
      },
    ],
    [
      'an item outside the columns',
      (text) => {
        const { y } = find(text, SHOP);
        text.pages[1]?.items.push({ s: 'new', x: 237, y, w: 9, h: 8, f: 0 });
      },
    ],
    [
      'both a charge and a credit',
      (text) => {
        const charge = cell(text, SHOP, 380);
        text.pages[1]?.items.push({ ...charge, x: 435 - charge.w });
      },
    ],
    [
      'a minus in a column without signs',
      (text) => {
        cell(text, SHOP, 380).s = '-2 510.03';
      },
    ],
    [
      'two charges',
      (text) => {
        text.pages[1]?.items.push({ ...cell(text, SHOP, 380) });
      },
    ],
    [
      'an unreadable fee',
      (text) => {
        const { y } = find(text, SHOP);
        text.pages[1]?.items.push({ s: 'x', x: 480, y, w: 5, h: 8, f: 0 });
      },
    ],
    [
      'no balance',
      (text) => {
        remove(text, cell(text, SHOP, 555));
      },
    ],
    [
      'no processing date',
      (text) => {
        remove(text, cell(text, SHOP, 95));
      },
    ],
  ])('does not guess a row with %s', (_name, damage) => {
    const text = load(DECEMBER);
    damage(text);
    const { operations, warnings } = parse(text);

    expect(operations).toHaveLength(32);
    expect(warnings).toEqual([
      {
        kind: 'unread_row',
        page: 2,
        text: expect.stringContaining(SHOP) as string,
      },
      expect.objectContaining({ kind: 'total_mismatch', total: 'out' }),
    ]);
  });

  it('keeps the wrapped line of an unread row with it', () => {
    const text = load(DECEMBER);
    remove(text, cell(text, 'CENTRU RECOLTARE', 555));
    const statement = parse(text);

    const unread = statement.warnings.filter(
      ({ kind }) => kind === 'unread_row',
    );
    expect(unread).toEqual([
      {
        kind: 'unread_row',
        page: 2,
        text: '2026-12-10 2026-12-11 CENTRU RECOLTARE -500.00 MDL 500.00 BUCUR',
      },
    ]);
    expect(byMerchant(statement, 'PEGAS TOPAZ')?.raw_merchant).toBe(
      'PEGAS TOPAZ 1',
    );
  });

  it('does not take an unknown block of unprocessed rows for spending', () => {
    const text = load(DECEMBER);
    const heading = find(text, 'Tranzacții în procesare');
    for (const item of text.pages[1]?.items ?? []) {
      if (item.y === heading.y && item.s === '#Cardul') item.s = '#Blocat';
    }
    heading.s = 'Tranzacții blocate';
    const { operations, warnings } = parse(text);

    expect(operations).toHaveLength(33);
    expect(warnings).toHaveLength(4);
    // The number and the name in a heading stay out.
    expect(warnings[0]).toEqual({
      kind: 'unread_row',
      page: 2,
      text: 'Tranzacții blocate',
    });
    expect(warnings.map(({ kind }) => kind)).toEqual(
      Array(4).fill('unread_row'),
    );
  });

  it('reads the rows of an unknown section without a mask', () => {
    const text = load(DECEMBER);
    find(text, '#Cardul').s = '#Depozit';
    const { operations, warnings } = parse(text);

    expect(warnings).toEqual([
      { kind: 'unread_row', page: 1, text: '#Depozit' },
    ]);
    expect(operations).toHaveLength(33);
    expect(new Set(operations.map((row) => row.account_mask))).toEqual(
      new Set(['0001', null]),
    );
  });

  it('reports the rows of a page whose table header is gone', () => {
    const whole = parse(load(DECEMBER)).operations;
    const text = load(DECEMBER);
    const [first, second] = text.pages;
    if (!first || !second) throw new Error('two pages expected');
    second.items = second.items.filter(({ y }) => y < 760);
    const { operations, warnings } = parse(text);

    expect(operations.length).toBeGreaterThan(0);
    expect(operations).toEqual(whole.slice(0, operations.length));
    const unread = warnings.filter(({ kind }) => kind === 'unread_row');
    expect(unread).toHaveLength(whole.length - operations.length);
    expect(unread).toContainEqual({
      kind: 'unread_row',
      page: 2,
      text: '2026-12-10 2026-12-11 CENTRU RECOLTARE -500.00 MDL 500.00 9 497.34 BUCUR',
    });
  });

  describe('section headings', () => {
    /** The line of the first `title`, left to right. */
    function heading(text: PdfText, title: string): PdfTextItem[] {
      const { y } = find(text, title);
      return (text.pages[0]?.items ?? [])
        .filter((item) => item.y === y)
        .sort((a, b) => a.x - b.x);
    }
    const regular = (text: PdfText): number =>
      text.fonts.findIndex(({ bold }) => !bold);

    it.each(['#Cont', '#Cardul'])('knows %s in any font', (title) => {
      const text = load(DECEMBER);
      for (const item of heading(text, title)) item.f = regular(text);
      expect(parse(text)).toEqual(parse(load(DECEMBER)));
    });

    it('knows a heading printed as one run', () => {
      const text = load(DECEMBER);
      const [title, ...rest] = heading(text, '#Cont');
      if (!title) throw new Error('no heading');
      title.s = [title, ...rest].map(({ s }) => s).join(' ');
      keep(text, (item) => !rest.includes(item));
      expect(parse(text)).toEqual(parse(load(DECEMBER)));
    });

    it('does not take the name for a mask', () => {
      const text = load(DECEMBER);
      const [, number] = heading(text, '#Cont');
      keep(text, (item) => item !== number);
      const { operations, warnings } = parse(text);

      expect(operations).toHaveLength(33);
      expect(operations[0]?.account_mask).toBeNull();
      expect(warnings).toEqual([
        { kind: 'unread_row', page: 1, text: '#Cont' },
      ]);
    });

    it('keeps a name printed without a number out', () => {
      const text = load(DECEMBER);
      const [title, ...rest] = heading(text, '#Cont');
      if (!title) throw new Error('no heading');
      title.s = '#Cont ION P.';
      keep(text, (item) => !rest.includes(item));
      expect(parse(text).warnings).toEqual([
        { kind: 'unread_row', page: 1, text: '#Cont' },
      ]);
    });

    it('keeps the number and the name of an unknown heading out', () => {
      const text = load(DECEMBER);
      const [title, ...rest] = heading(text, '#Cont');
      if (!title) throw new Error('no heading');
      title.s = '#Depozit 10000000001 ION P.';
      title.f = regular(text);
      keep(text, (item) => !rest.includes(item));
      expect(parse(text).warnings).toEqual([
        { kind: 'unread_row', page: 1, text: '#Depozit' },
      ]);
    });
  });

  it('reads a row printed in bold', () => {
    const text = load(DECEMBER);
    const { y } = find(text, SHOP);
    const bold = text.fonts.findIndex((font) => font.bold);
    for (const item of text.pages[1]?.items ?? []) {
      if (item.y === y) item.f = bold;
    }
    expect(parse(text)).toEqual(parse(load(DECEMBER)));
  });

  it('knows the table header in any font', () => {
    const text = load(DECEMBER);
    for (const item of text.pages[1]?.items ?? []) {
      if (item.y > 760) {
        item.f = text.fonts.findIndex(({ bold }) => !bold);
      }
    }
    expect(parse(text)).toEqual(parse(load(DECEMBER)));
  });

  describe('a page without its table header', () => {
    /** Page 2 keeps the other header lines, now in a regular font. */
    function headless(): PdfText {
      const text = load(DECEMBER);
      const page = text.pages[1];
      if (!page) throw new Error('two pages expected');
      page.items = page.items.filter(({ s }) => s !== 'tranzacție');
      for (const item of page.items) {
        if (item.y > 760) {
          item.f = text.fonts.findIndex(({ bold }) => !bold);
        }
      }
      return text;
    }

    it('leaves the last operation of the page before as it was', () => {
      const whole = parse(load(DECEMBER)).operations;
      const { operations } = parse(headless());
      expect(operations).toEqual(whole.slice(0, operations.length));
    });

    it('reports a row whose date is damaged, with its wrapped line', () => {
      const text = headless();
      cell(text, 'CENTRU RECOLTARE', 40).s = '10 dec';
      expect(parse(text).warnings).toContainEqual({
        kind: 'unread_row',
        page: 2,
        text: '10 dec 2026-12-11 CENTRU RECOLTARE -500.00 MDL 500.00 9 497.34 BUCUR',
      });
    });

    it('reports a description wrapped onto it', () => {
      const text = headless();
      text.pages[1]?.items.push({
        s: 'TAIL',
        x: 150,
        y: 758,
        w: 20,
        h: 8,
        f: text.fonts.findIndex(({ bold }) => !bold),
      });
      expect(parse(text).warnings).toContainEqual({
        kind: 'unread_row',
        page: 2,
        text: 'TAIL',
      });
    });
  });

  it('reports a total it cannot find', () => {
    const text = load(DECEMBER);
    remove(text, find(text, 'Total ieșiri:'));
    const { operations, warnings } = parse(text);

    expect(operations).toHaveLength(33);
    expect(warnings).toEqual([{ kind: 'total_missing', total: 'out' }]);
  });

  it('reports a total that differs', () => {
    const text = load(DECEMBER);
    find(text, '33 139.00').s = '33 139.01';
    expect(parse(text).warnings).toEqual([
      {
        kind: 'total_mismatch',
        total: 'in',
        expected: '33139.01',
        actual: '33139.00',
      },
    ]);
  });
});

describe('parseMaibStatement: other accounts', () => {
  it('takes the currency of the account from the header', () => {
    const text = load(DECEMBER);
    // The value next to "Valuta contului:", the first MDL of the statement.
    find(text, 'MDL').s = 'EUR';
    const { operations } = parse(text);

    expect(operations).toHaveLength(33);
    for (const row of operations) {
      expect(row).toMatchObject({ currency: 'EUR', original_currency: 'MDL' });
    }
  });

  it('reads millions', () => {
    const text = load(DECEMBER);
    setNumber(text, SHOP, 300, '-1 234 567.89');
    setNumber(text, SHOP, 380, '1 234 567.89');
    expect(byMerchant(parse(text), SHOP)).toMatchObject({
      amount: '-1234567.89',
      original_amount: null,
      original_currency: null,
    });
  });
});

describe('parseMaibStatement: values the database cannot hold', () => {
  const unreadOf = (text: PdfText): string[] =>
    parse(text).warnings.flatMap((warning) =>
      warning.kind === 'unread_row' ? [warning.text ?? ''] : [],
    );

  it('reports a row of year 0000', () => {
    const text = load(DECEMBER);
    cell(text, SHOP, 40).s = '0000-12-05';
    expect(parse(text).operations).toHaveLength(32);
    expect(parse(text).warnings[0]).toMatchObject({
      kind: 'unread_row',
      text: expect.stringContaining('0000-12-05') as string,
    });
  });

  it('reports a sum of 18 digits', () => {
    const text = load(DECEMBER);
    setNumber(text, SHOP, 300, '-123 456 789 012 345 678.00');
    setNumber(text, SHOP, 380, '123 456 789 012 345 678.00');
    expect(parse(text).operations).toHaveLength(32);
    expect(unreadOf(text)).toHaveLength(1);
  });

  it('reads a sum of 17 digits', () => {
    const text = load(DECEMBER);
    setNumber(text, SHOP, 300, '-12 345 678 901 234 567.00');
    setNumber(text, SHOP, 380, '12 345 678 901 234 567.00');
    expect(byMerchant(parse(text), SHOP)?.amount).toBe('-12345678901234567.00');
  });

  it('reads a description of 500 characters', () => {
    const text = load(DECEMBER);
    find(text, SHOP).s = 'x'.repeat(500);
    expect(parse(text)).toMatchObject({ warnings: [] });
    expect(byMerchant(parse(text), 'xxx')?.raw_merchant).toHaveLength(500);
  });

  it('reports a longer one, with a part of its text', () => {
    const text = load(DECEMBER);
    find(text, SHOP).s = `${SHOP} ${'www '.repeat(8_000)}`;
    expect(parse(text).operations).toHaveLength(32);
    const [unread, ...others] = unreadOf(text);
    expect(others).toEqual([]);
    expect(unread).toContain(SHOP);
    expect(unread?.length).toBeLessThanOrEqual(501);
  });

  it('strips NUL and broken Unicode from a description', () => {
    const text = load(DECEMBER);
    find(text, SHOP).s = 'LIN\0EL\ud800LA \u{1F600}';
    expect(byMerchant(parse(text), 'LINELLA \u{1F600}')).toMatchObject({
      amount: '-2510.03',
    });
  });

  it('strips them from a warning', () => {
    const text = load(DECEMBER);
    remove(text, cell(text, SHOP, 380));
    find(text, SHOP).s = 'LIN\0EL\ud800LA \u{1F600}';
    const [unread] = unreadOf(text);
    expect(unread).toContain('LINELLA \u{1F600}');
    expect(unread).not.toContain('\0');
    expect(unread).not.toMatch(/\p{Cs}/u);
  });

  it('drops an item left empty', () => {
    const text = load(DECEMBER);
    const { y } = find(text, SHOP);
    text.pages[1]?.items.push({ s: '\0', x: 237, y, w: 9, h: 8, f: 0 });
    expect(parse(text)).toEqual(parse(load(DECEMBER)));
  });
});

describe('parseMaibStatement: nothing to read', () => {
  it.each<[string, (text: PdfText) => void]>([
    [
      'a table header',
      (text) => {
        keep(text, ({ s }) => s !== 'tranzacție');
      },
    ],
    [
      'the currency of the account',
      (text) => {
        remove(text, find(text, 'Valuta contului:'));
      },
    ],
    [
      'a single readable row',
      (text) => {
        keep(text, ({ x, w }) => Math.abs(x + w - 555) > 1);
      },
    ],
  ])('gives up without %s', (_name, damage) => {
    const text = load(DECEMBER);
    damage(text);
    expect(parseMaibStatement(text)).toBeNull();
  });

  /** A statement of a period without operations. */
  function emptyPeriod(): PdfText {
    const text = load(DECEMBER);
    for (const total of ['26 932.60', '33 139.00'])
      find(text, total).s = '0.00';
    text.pages.splice(1);
    keep(text, ({ y }) => y > 500 || y < 50);
    return text;
  }

  it('accepts a period without operations', () => {
    expect(parse(emptyPeriod())).toMatchObject({
      operations: [],
      warnings: [],
    });
  });

  it('gives up on an empty period with a stray line', () => {
    const text = emptyPeriod();
    const stray = { s: 'x', x: 40, y: 400, w: 5, h: 8, f: 0 };
    text.pages[0]?.items.push(stray);
    expect(parseMaibStatement(text)).toBeNull();
  });
});

describe('isMaibStatement', () => {
  it.each([JUNE, DECEMBER])('knows %s', (period) => {
    expect(isMaibStatement(load(period))).toBe(true);
  });

  it.each(['AGRNMD2X', 'EXTRAS DE CONT'])('needs %s', (mark) => {
    const text = load(DECEMBER);
    keep(text, ({ s }) => !s.includes(mark));
    expect(isMaibStatement(text)).toBe(false);
  });

  it('refuses an empty document', () => {
    expect(isMaibStatement({ fonts: [], pages: [] })).toBe(false);
  });
});
