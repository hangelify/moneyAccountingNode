import type { EntityManager } from '@mikro-orm/core';
import type { Currency } from '../../types/currency.enum';
import {
  type BankBillMatch,
  type BankCharge,
  billedSum,
  type BillToMatch,
  cachedNameKey,
  DATE_SLACK_DAYS,
  ratePair,
} from './bank-bill-match';
import { isNotDismissed } from './bill-dismissals';
import { type CandidateRow, cents } from './bill-duplicates';
import {
  CANDIDATE_COLUMNS,
  CANDIDATE_TABLES,
  type RawCandidate,
  runSql,
  toCandidateRow,
} from './candidate-rows';
import { hasOperation, IS_CONFIRMED, IS_FREE } from './free-bills';

/** A match that is one: strong or weak. */
type RealMatch = BankBillMatch & { level: 'strong' | 'weak' };

/** A bank expense and a bill that may be one purchase (HAN-83). */
export interface BankHit {
  /** The bank expense of `findBankBills`, the other bill of `findReceipts`. */
  row: CandidateRow;
  match: RealMatch;
  /** The expense has the sum and currency the import gave it, and no live duplicate. */
  untouched: boolean;
}

/** The operation of a bank expense as it is read, next to a `RawCandidate`. */
interface RawCharge {
  charged: string;
  charged_currency: Currency;
  original_amount: string | null;
  original_currency: Currency | null;
  operation_date: string;
  booking_date: string | null;
  raw_merchant: string;
  expense_market_id: string | null;
  /** Of the expense. */
  billed: string;
  billed_currency: Currency | null;
  has_duplicate: boolean;
}

/** An operation `t` that is spent on a bill. */
const IS_SPENT = `t.status in ('created', 'linked')`;

/**
 * The operation `t` of the bank expense `expense`. The text of another
 * household's statement, or of anything but an expense, is not read: the name
 * of the expense's own shop stands for it.
 */
const chargeColumns = (expense: string): string => `
              t.amount::text as charged, t.currency::text as charged_currency,
              t.original_amount::text as original_amount,
              t.original_currency::text as original_currency,
              t.operation_date::text as operation_date,
              t.booking_date::text as booking_date,
              case when t.household_id = ${expense}.household_id and t.type = 'expense'
                   then t.raw_merchant
                   else coalesce((select name from markets
                                  where id = ${expense}.market_id), '')
                   end as raw_merchant,
              ${expense}.market_id as expense_market_id,
              ${expense}.amount::text as billed,
              ${expense}.currency::text as billed_currency,
              exists (select 1 from bills d
                      where d.duplicate_of_id = ${expense}.id
                        and d.deleted_at is null) as has_duplicate`;

/**
 * An operation `t` whose days and sums a bill may have. A superset of what
 * the matcher takes, which allows a tip of 15%; `day` is used once and `sum`
 * four times.
 */
const isLikely = (day: string, sum: string): string => `
              ${day} between t.operation_date - ${String(DATE_SLACK_DAYS)}
                and greatest(t.operation_date, t.booking_date) + ${String(DATE_SLACK_DAYS)}
              and (abs(t.amount) between ${sum} and ${sum} * 1.16
                or abs(t.original_amount) between ${sum} and ${sum} * 1.16)`;

/**
 * Live confirmed bank expenses that may be the purchase of `probe`: the
 * nearest day, then the order of the statement. None when the saved bill
 * `billId` has an operation: an equal purchase is another one then. Pairs
 * dismissed with it are left out. One query.
 */
export async function findBankBills(
  em: EntityManager,
  householdId: string,
  probe: BillToMatch,
  billId?: string,
): Promise<BankHit[]> {
  const bill = { ...probe, amount: cents(probe.amount) / 100 };
  const saved = billId
    ? `and b.id <> ?
              and not ${hasOperation('?::uuid')}
              and ${isNotDismissed('?::uuid', 'b.id')}`
    : '';
  const rows = await runSql<RawCandidate & RawCharge>(
    em,
    `select ${CANDIDATE_COLUMNS}, ${chargeColumns('b')}
       from ${CANDIDATE_TABLES}
       join bank_transactions t on t.bill_id = b.id and ${IS_SPENT}
      where b.household_id = ? and b.source = 'bank' and ${IS_CONFIRMED}
        and ${isLikely('?::date', '?::numeric')} ${saved}
      order by t.operation_date, t.row_index, t.id`,
    [
      householdId,
      bill.bill_date,
      ...Array<number>(4).fill(bill.amount),
      ...(billId ? Array<string>(5).fill(billId) : []),
    ],
  );
  return rate(rows, () => bill);
}

/**
 * The reverse: free photo and manual bills that may be the purchase of a bank
 * expense, the nearest day first. One query.
 */
export async function findReceipts(
  em: EntityManager,
  householdId: string,
  bankBillId: string,
): Promise<BankHit[]> {
  const rows = await runSql<RawCandidate & RawCharge>(
    em,
    `select ${CANDIDATE_COLUMNS}, ${chargeColumns('e')}
       from ${CANDIDATE_TABLES}
       join bills e on e.id = ? and e.household_id = b.household_id
        and e.source = 'bank' and e.status = 'confirmed' and e.deleted_at is null
       join bank_transactions t on t.bill_id = e.id and ${IS_SPENT}
      where b.household_id = ? and b.source in ('photo', 'manual') and ${IS_FREE}
        and ${isLikely('b.bill_date', 'b.amount')}
        and ${isNotDismissed('e.id', 'b.id')}
      order by b.created_at desc, b.id`,
    [bankBillId, householdId],
  );
  return rate(rows, toCandidateRow);
}

/** The pairs of `rows` the matcher takes, the nearest day first. */
function rate(
  rows: (RawCandidate & RawCharge)[],
  billOf: (row: RawCandidate) => BillToMatch,
): BankHit[] {
  const keyOf = cachedNameKey();
  return rows
    .flatMap((raw): BankHit[] => {
      const charge = toCharge(raw);
      const bill = billOf(raw);
      const match = ratePair(
        { charge, key: keyOf(charge.raw_merchant) },
        { bill, key: keyOf(bill.market_name) },
      );
      return isReal(match)
        ? [{ row: toCandidateRow(raw), match, untouched: isUntouched(raw) }]
        : [];
    })
    .toSorted((a, b) => a.match.day_distance - b.match.day_distance);
}

function toCharge(raw: RawCharge): BankCharge {
  return {
    amount: raw.charged,
    currency: raw.charged_currency,
    original_amount: raw.original_amount,
    original_currency: raw.original_currency,
    operation_date: raw.operation_date,
    booking_date: raw.booking_date,
    raw_merchant: raw.raw_merchant,
    market_id: raw.expense_market_id,
  };
}

function isUntouched(raw: RawCharge): boolean {
  const imported = billedSum(toCharge(raw));
  return (
    !raw.has_duplicate &&
    imported.currency === raw.billed_currency &&
    cents(imported.amount) === cents(Number(raw.billed))
  );
}

function isReal(match: BankBillMatch): match is RealMatch {
  return match.level !== 'none';
}
