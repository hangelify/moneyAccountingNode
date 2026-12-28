import type {
  PdfText,
  PdfTextItem,
  PdfTextPage,
} from '../../../common/utils/pdf-text';
import type { StatementTotal } from '../../../types/bank-statement-warning';
import { toAmount } from './maib-values';

// The layout is described in test/fixtures/bank-statements/maib/README.md.

const LINE_TOLERANCE_PT = 1;
const EDGE_TOLERANCE_PT = 1.5;
/** The page number is printed below it. */
const FOOTER_Y = 50;

export type Column =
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

export interface Line {
  y: number;
  /** Left to right. */
  items: PdfTextItem[];
  bold: boolean;
}

/** A line of the table that becomes an operation or a warning. */
export interface Entry {
  page: number;
  mask: string | null;
  items: PdfTextItem[];
  /** False for a heading and on a page with unknown columns. */
  readable: boolean;
}

/** The entries of the operations table, in the order of the statement. */
export function readTable(pages: Line[][]): Entry[] {
  return new TableReader().read(pages);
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
      // Unknown columns: what looks like a wrapped line may be the header.
      if (start === 0) this.current = null;
      for (const line of lines.slice(start)) {
        if (textOf(line).startsWith('Sfârșitul extrasului')) {
          return this.entries;
        }
        if (isPageNumber(line)) continue;
        if (isHeading(line)) this.readHeading(line, index + 1, start > 0);
        else this.readRow(line, index + 1, start > 0);
      }
    }
    return this.entries;
  }

  private readHeading(line: Line, page: number, inTable: boolean): void {
    const text = textOf(line);
    this.current = null;
    this.processing = text.startsWith('Tranzacții în procesare');
    if (this.processing) return;
    const known = /^#(?:Cont|Cardul)\b/.test(text);
    // Without a table header above it, it may be a changed table header.
    if (!known && !inTable) return;
    this.mask = known ? maskOf(text) : null;
    if (this.mask === null) this.add(page, titleOf(line), false);
  }

  private readRow(line: Line, page: number, inTable: boolean): void {
    if (this.processing) return;
    if (this.current && isWrappedDescription(line)) {
      this.current.items.push(...line.items);
    } else if (inTable || looksLikeRow(line)) {
      this.current = this.add(page, [...line.items], inTable);
    } else {
      this.current = null;
    }
  }

  private add(page: number, items: PdfTextItem[], readable: boolean): Entry {
    const entry = { page, mask: this.mask, items, readable };
    this.entries.push(entry);
    return entry;
  }
}

/** Bold or not: a heading taken for a row would show the holder's name. */
function isHeading(line: Line): boolean {
  const [first] = line.items;
  if (first?.s.startsWith('#') && columnOf(first) === 'operation_date') {
    return true;
  }
  return line.bold && !startsWithDate(line) && !isWrappedDescription(line);
}

/** `#Cont <number> <name>` or `#Cardul <first 6>******<last 4>`. */
function maskOf(heading: string): string | null {
  const number =
    /^#Cont (\d{4,})(?: \D|$)/.exec(heading) ??
    /^#Cardul (\d+\*+\d{4})(?: \D|$)/.exec(heading);
  return number?.[1]?.slice(-4) ?? null;
}

/** Without the account number and the holder's name that may follow. */
function titleOf({ items }: Line): PdfTextItem[] {
  return items.slice(0, 1).map((item) => {
    const end = item.s.startsWith('#') ? ' ' : /[\d*]/;
    return { ...item, s: item.s.split(end, 1).join('').trim() };
  });
}

/** On a page with unknown columns: worth a warning, unlike a header line. */
function looksLikeRow(line: Line): boolean {
  if (startsWithDate(line)) return true;
  return line.items.some((item) => {
    const column = columnOf(item);
    if (column === 'description') {
      return line.items.length === 1 && item.s !== 'Descrierea operațiunii';
    }
    return column !== undefined && toAmount(item.s) !== null;
  });
}

const startsWithDate = ({ items }: Line): boolean =>
  /^\d{4}-\d{2}-\d{2}/.test(items[0]?.s ?? '');

export function columnOf({ x, w }: PdfTextItem): Column | undefined {
  return COLUMNS.find((column) =>
    isNear(column.edge === 'left' ? x : x + w, column.x, EDGE_TOLERANCE_PT),
  )?.column;
}

/**
 * Without NUL and unpaired surrogates, which PostgreSQL stores neither in
 * text nor in jsonb; an item with nothing else in it is left out.
 */
function cleaned(item: PdfTextItem): PdfTextItem[] {
  const s = item.s.replaceAll('\0', '').replace(/\p{Cs}/gu, '');
  return s.trim() === '' ? [] : [{ ...item, s }];
}

/** The lines of a page, top to bottom. */
export function toLines(page: PdfTextPage, fonts: PdfText['fonts']): Line[] {
  const lines: Line[] = [];
  for (const item of page.items.flatMap(cleaned).sort((a, b) => b.y - a.y)) {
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

/**
 * Index of the first line below the table header; 0 without a header. Its
 * last line is the end of "sold după tranzacție", alone in the last column.
 */
export function tableStart(lines: Line[]): number {
  return (
    lines.findIndex(
      ({ items: [item, ...others] }) =>
        item?.s === 'tranzacție' &&
        others.length === 0 &&
        isNear(item.x, 490, EDGE_TOLERANCE_PT),
    ) + 1
  );
}

/** The item right of a label in the statement header. */
export function valueOf(header: Line[], label: string): string | undefined {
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

const textOf = ({ items }: Line): string => items.map(({ s }) => s).join(' ');

const isNear = (a: number, b: number, tolerance: number): boolean =>
  Math.abs(a - b) <= tolerance;
