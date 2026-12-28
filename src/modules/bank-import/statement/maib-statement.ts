import type {
  PdfText,
  PdfTextItem,
  PdfTextPage,
} from '../../../common/utils/pdf-text';
import { BankCode } from '../../../types/bank-code.enum';
import { BankStatementFormat } from '../../../types/bank-statement-format.enum';
import { Currency } from '../../../types/currency.enum';
import type {
  ParsedOperation,
  ParsedStatement,
  StatementTotal,
  StatementWarning,
} from './parsed-statement';

// The layout is described in test/fixtures/bank-statements/maib/README.md.

const LINE_TOLERANCE_PT = 1;
const EDGE_TOLERANCE_PT = 1.5;
/** The page number is printed below it. */
const FOOTER_Y = 50;

type Column =
  | 'operation_date'
  | 'booking_date'
  | 'description'
  | 'original_amount'
  | 'original_currency'
  | StatementTotal
  | 'balance';

/** Text is aligned left, numbers right. */
const COLUMNS: { column: Column; edge: 'left' | 'right'; x: number }[] = [
  { column: 'operation_date', edge: 'left', x: 40 },
  { column: 'booking_date', edge: 'left', x: 95 },
  { column: 'description', edge: 'left', x: 150 },
  { column: 'original_currency', edge: 'left', x: 305 },
  { column: 'original_amount', edge: 'right', x: 300 },
  { column: 'out', edge: 'right', x: 380 },
  { column: 'in', edge: 'right', x: 435 },
  { column: 'fee', edge: 'right', x: 485 },
  { column: 'balance', edge: 'right', x: 555 },
];

/** Not "Sold final": maib subtracts the fee from it twice. */
const TOTAL_LABELS: Record<StatementTotal, string> = {
  out: 'Total ieșiri:',
  in: 'Total intrări:',
  fee: 'Total comision:',
};

interface Line {
  y: number;
  /** Left to right. */
  items: PdfTextItem[];
  bold: boolean;
}

/** A line of the table that becomes an operation or a warning. */
interface Entry {
  page: number;
  mask: string | null;
  items: PdfTextItem[];
  /** False for an unknown heading and on a page with unknown columns. */
  readable: boolean;
}

export function isMaibStatement({ pages }: PdfText): boolean {
  const items = pages[0]?.items ?? [];
  return (
    items.some(({ s }) => s.includes('AGRNMD2X')) &&
    items.some(({ s }) => s.includes('EXTRAS DE CONT'))
  );
}

/**
 * The operations of a maib statement. A line that is not understood becomes
 * a warning: a guess could lose an expense or turn it into income. Null when
 * there is no operations table, no account currency, or no row could be read.
 */
export function parseMaibStatement(text: PdfText): ParsedStatement | null {
  const pages = text.pages.map((page) => toLines(page, text.fonts));
  const header = pages[0] ?? [];
  const currency = toCurrency(valueOf(header, 'Valuta contului:'));
  if (!currency || !pages.some((lines) => tableStart(lines) > 0)) return null;

  const operations: ParsedOperation[] = [];
  const unread: StatementWarning[] = [];
  for (const entry of new TableReader().read(pages)) {
    const operation = entry.readable ? toOperation(entry, currency) : null;
    if (operation) operations.push(operation);
    else unread.push(toWarning(entry));
  }
  if (operations.length === 0 && unread.length > 0) return null;
  return {
    bank: BankCode.MAIB,
    format: BankStatementFormat.PDF,
    operations,
    warnings: [...unread, ...checkTotals(header, operations)],
  };
}

/** Walks the pages and collects the entries of the operations table. */
class TableReader {
  private readonly entries: Entry[] = [];
  private mask: string | null = null;
  /** Inside the block of operations the bank has not processed yet. */
  private processing = false;
  /** The row a wrapped description belongs to. */
  private current: Entry | null = null;

  read(pages: Line[][]): Entry[] {
    for (const [index, lines] of pages.entries()) {
      const start = tableStart(lines);
      for (const line of lines.slice(start)) {
        if (textOf(line).startsWith('Sfârșitul extrasului')) {
          return this.entries;
        }
        if (isPageNumber(line)) continue;
        if (line.bold) this.readHeading(line, index + 1, start > 0);
        else this.readRow(line, index + 1, start > 0);
      }
    }
    return this.entries;
  }

  private readHeading(line: Line, page: number, inTable: boolean): void {
    const [title, number] = line.items;
    this.current = null;
    this.processing = title?.s.startsWith('Tranzacții în procesare') ?? false;
    if (this.processing) return;
    if (/^#(?:Cont|Cardul)$/.test(title?.s ?? '') && number) {
      this.mask = number.s.slice(-4);
      return;
    }
    // Without a table header above it, it may be a changed table header.
    if (!inTable) return;
    this.mask = null;
    // Only the title: an account number and a name may follow it.
    this.entries.push({
      page,
      mask: null,
      items: line.items.slice(0, 1),
      readable: false,
    });
  }

  private readRow(line: Line, page: number, inTable: boolean): void {
    if (this.processing) return;
    if (this.current && isWrappedDescription(line)) {
      this.current.items.push(...line.items);
      return;
    }
    if (!inTable && !isDate(line.items[0]?.s)) return;
    this.current = {
      page,
      mask: this.mask,
      items: [...line.items],
      readable: inTable,
    };
    this.entries.push(this.current);
  }
}

/** Null when anything about the row is missing, unexpected or contradictory. */
function toOperation(entry: Entry, currency: Currency): ParsedOperation | null {
  const cells = toCells(entry.items);
  if (!cells) return null;
  const operationDate = cells.get('operation_date');
  const bookingDate = cells.get('booking_date');
  const description = cells.get('description');
  const balance = toAmount(cells.get('balance'));
  if (!isDate(operationDate) || !isDate(bookingDate)) return null;
  if (!description || !balance) return null;
  const money = toMoney(cells, currency);
  if (!money) return null;
  return {
    account_mask: entry.mask,
    operation_date: operationDate,
    booking_date: bookingDate,
    ...money,
    balance_after: balance,
    raw_merchant: description,
  };
}

type Money = Pick<
  ParsedOperation,
  'amount' | 'currency' | 'original_amount' | 'original_currency' | 'fee'
>;

/**
 * The account columns have no sign: the column gives it, and the signed
 * original amount has to agree.
 */
function toMoney(cells: Map<Column, string>, currency: Currency): Money | null {
  const charged = cells.has('out');
  if (charged === cells.has('in')) return null;
  const value = toUnsigned(cells.get(charged ? 'out' : 'in'));
  const original = toAmount(cells.get('original_amount'));
  const originalCurrency = toCurrency(cells.get('original_currency'));
  if (!value || !original || !originalCurrency) return null;
  if (toCents(value) === 0n || toCents(original) === 0n) return null;
  if (original.startsWith('-') !== charged) return null;
  const fee = cells.has('fee') ? toUnsigned(cells.get('fee')) : null;
  if (cells.has('fee') && !fee) return null;

  const amount = charged ? `-${value}` : value;
  const same = original === amount && originalCurrency === currency;
  return {
    amount,
    currency,
    original_amount: same ? null : original,
    original_currency: same ? null : originalCurrency,
    fee,
  };
}

/** Null when an item is outside the columns or a column has two values. */
function toCells(items: PdfTextItem[]): Map<Column, string> | null {
  const cells = new Map<Column, string>();
  for (const item of items) {
    const column = columnOf(item);
    if (!column) return null;
    const above = cells.get(column);
    if (above !== undefined && column !== 'description') return null;
    cells.set(column, above === undefined ? item.s : `${above} ${item.s}`);
  }
  return cells;
}

function columnOf({ x, w }: PdfTextItem): Column | undefined {
  return COLUMNS.find((column) =>
    isNear(column.edge === 'left' ? x : x + w, column.x, EDGE_TOLERANCE_PT),
  )?.column;
}

function checkTotals(
  header: Line[],
  operations: ParsedOperation[],
): StatementWarning[] {
  const sums: Record<StatementTotal, bigint> = { out: 0n, in: 0n, fee: 0n };
  for (const { amount, fee } of operations) {
    const value = toCents(amount);
    if (value < 0n) sums.out -= value;
    else sums.in += value;
    if (fee) sums.fee += toCents(fee);
  }
  const warnings: StatementWarning[] = [];
  for (const total of ['out', 'in', 'fee'] as const) {
    const expected = toAmount(valueOf(header, TOTAL_LABELS[total]));
    const actual = fromCents(sums[total]);
    if (!expected) warnings.push({ kind: 'total_missing', total });
    else if (toCents(expected) !== sums[total]) {
      warnings.push({ kind: 'total_mismatch', total, expected, actual });
    }
  }
  return warnings;
}

function toWarning({ page, items }: Entry): StatementWarning {
  return {
    kind: 'unread_row',
    page,
    text: items.map(({ s }) => s).join(' '),
  };
}

/** The lines of a page, top to bottom. */
function toLines(page: PdfTextPage, fonts: PdfText['fonts']): Line[] {
  const lines: Line[] = [];
  for (const item of [...page.items].sort((a, b) => b.y - a.y)) {
    const line = lines.at(-1);
    if (line && isNear(line.y, item.y, LINE_TOLERANCE_PT)) {
      line.items.push(item);
    } else {
      lines.push({ y: item.y, items: [item], bold: false });
    }
  }
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    line.bold = line.items.every(({ f }) => fonts[f]?.bold);
  }
  return lines;
}

/** Index of the first line below the table header; 0 without a header. */
function tableStart(lines: Line[]): number {
  return (
    lines.findIndex((line) => line.bold && textOf(line) === 'tranzacție') + 1
  );
}

/** The item right of a label in the statement header. */
function valueOf(header: Line[], label: string): string | undefined {
  for (const { items } of header) {
    const index = items.findIndex(({ s }) => s === label);
    if (index >= 0) return items[index + 1]?.s;
  }
  return undefined;
}

function isWrappedDescription({ items }: Line): boolean {
  const [item, ...others] = items;
  return (
    item !== undefined &&
    others.length === 0 &&
    columnOf(item) === 'description'
  );
}

function isPageNumber(line: Line): boolean {
  return line.y < FOOTER_Y && /^\d+ din \d+$/.test(textOf(line));
}

function isDate(text: string | undefined): text is string {
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  // An impossible day is invalid or rolls over to the next month.
  return !isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

function toCurrency(text: string | undefined): Currency | null {
  return Object.values(Currency).find((code) => code === text) ?? null;
}

/** "-1 216.86" → "-1216.86" */
function toAmount(text: string | undefined): string | null {
  if (!text || !/^-?\d{1,3}(?: \d{3})*\.\d{2}$/.test(text)) return null;
  return text.replaceAll(' ', '');
}

function toUnsigned(text: string | undefined): string | null {
  return text?.startsWith('-') ? null : toAmount(text);
}

const toCents = (amount: string): bigint => BigInt(amount.replace('.', ''));

function fromCents(cents: bigint): string {
  const digits = cents.toString().padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

const textOf = ({ items }: Line): string => items.map(({ s }) => s).join(' ');

const isNear = (a: number, b: number, tolerance: number): boolean =>
  Math.abs(a - b) <= tolerance;
