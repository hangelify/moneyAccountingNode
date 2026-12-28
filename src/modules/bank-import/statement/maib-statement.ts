import type { PdfText, PdfTextItem } from '../../../common/utils/pdf-text';
import { BankCode } from '../../../types/bank-code.enum';
import { BankStatementFormat } from '../../../types/bank-statement-format.enum';
import type {
  StatementTotal,
  StatementWarning,
} from '../../../types/bank-statement-warning';
import type { Currency } from '../../../types/currency.enum';
import {
  columnOf,
  readTable,
  tableStart,
  toLines,
  valueOf,
} from './maib-table';
import type { Column, Entry, Line } from './maib-table';
import {
  fromCents,
  isDate,
  isDescription,
  toAmount,
  toCents,
  toCurrency,
  toUnsigned,
  toWarningText,
} from './maib-values';
import type { ParsedOperation, ParsedStatement } from './parsed-statement';

/** Not "Sold final": maib subtracts the fee from it twice. */
const TOTAL_LABELS: Record<StatementTotal, string> = {
  out: 'Total ieșiri:',
  in: 'Total intrări:',
  fee: 'Total comision:',
};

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
  for (const entry of readTable(pages)) {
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

/** Null when anything about the row is missing, unexpected or contradictory. */
function toOperation(entry: Entry, currency: Currency): ParsedOperation | null {
  const cells = toCells(entry.items);
  if (!cells) return null;
  const operationDate = cells.get('operation_date');
  const bookingDate = cells.get('booking_date');
  const description = cells.get('description');
  const balance = toAmount(cells.get('balance'));
  if (!isDate(operationDate) || !isDate(bookingDate)) return null;
  if (!isDescription(description) || !balance) return null;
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
    text: toWarningText(items.map(({ s }) => s).join(' ')),
  };
}
