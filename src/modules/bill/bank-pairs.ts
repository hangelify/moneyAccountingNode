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
import { uuids } from '../../common/utils/uuid-array';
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

/** The same, in the list of the household's pairs. */
export interface BankPair {
  bankBillId: string;
  otherId: string;
  match: RealMatch;
}

/** The operation of a bank expense as it is read, next to a `RawCandidate`. */
interface RawCharge {
  expense_id: string;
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

/** How many times a bill its charge may be; a bit more than a tip of 15%. */
const MOST_CHARGED = '1.16';

/** An operation `t` that is spent on a bill. */
const IS_SPENT = `t.status in ('created', 'linked')`;

/**
 * The operation `t` of the bank expense `expense`. The text of another
 * household's statement, or of anything but an expense, is not read: the name
 * of the expense's own shop stands for it.
 */
const chargeColumns = (expense: string): string => `
              ${expense}.id as expense_id,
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
 * the matcher takes; `day` is used once and `sum` four times.
 */
const isLikely = (day: string, sum: string): string => `
              ${day} between t.operation_date - ${String(DATE_SLACK_DAYS)}
                and greatest(t.operation_date, t.booking_date) + ${String(DATE_SLACK_DAYS)}
              and (abs(t.amount) between ${sum} and ${sum} * ${MOST_CHARGED}
                or abs(t.original_amount) between ${sum} and ${sum} * ${MOST_CHARGED})`;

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
  return rate(rows, () => bill).map(toHit);
}

/**
 * Locks, by id, the bills of `ids` and the bank expenses that may be
 * `purchase`; returns the locked ones. What they are now is read apart from
 * the lock, which does not see what it waited for.
 */
export async function lockWithBankBills(
  em: EntityManager,
  householdId: string,
  ids: string[],
  purchase?: { amount: number; bill_date: string },
): Promise<Set<string>> {
  const likely = purchase
    ? `or (b.source = 'bank' and b.status = 'confirmed' and exists (
              select 1 from bank_transactions t
               where t.bill_id = b.id and ${IS_SPENT}
                 and ${isLikely('?::date', '?::numeric')}))`
    : '';
  const locked = await runSql<{ id: string }>(
    em,
    `select b.id from bills b
      where b.household_id = ? and b.deleted_at is null
        and (b.id = any(?::uuid[]) ${likely})
      order by b.id
        for update`,
    [
      householdId,
      uuids(ids),
      ...(purchase
        ? [purchase.bill_date, ...Array<number>(4).fill(purchase.amount)]
        : []),
    ],
  );
  return new Set(locked.map(({ id }) => id));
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
  return rate(rows, toCandidateRow).map(toHit);
}

/**
 * Every bank expense with the free photo and manual bills that may be its
 * purchase, dismissed pairs left out; the range is of both bills' dates. The
 * sums are joined by equality, one for the purchase and one for the debited
 * sum, and tips by the day, so not every pair is compared. One query.
 */
export async function findBankPairs(
  em: EntityManager,
  householdId: string,
  range: { date_from?: string; date_to?: string },
): Promise<BankPair[]> {
  const inRange = `b.bill_date between coalesce(?::date, '-infinity')
                       and coalesce(?::date, 'infinity')`;
  const days = [range.date_from ?? null, range.date_to ?? null];
  const rows = await runSql<RawCandidate & RawCharge>(
    em,
    `with charge as materialized (
       select b.id as expense_id, t.id as operation_id,
              coalesce(t.original_currency, t.currency) as currency,
              abs(coalesce(t.original_amount, t.amount)) as purchase,
              case when coalesce(t.original_currency, t.currency) = t.currency
                   then abs(t.amount) end as debited,
              t.operation_date,
              greatest(t.operation_date, t.booking_date) as last_date
         from bills b
         join bank_transactions t on t.bill_id = b.id and ${IS_SPENT}
        where b.household_id = ? and b.source = 'bank' and ${IS_CONFIRMED}
          and ${inRange}
     ), receipt as materialized (
       select b.id, b.amount, b.currency, b.bill_date
         from bills b
        where b.household_id = ? and b.source in ('photo', 'manual')
          and ${IS_CONFIRMED} and ${inRange}
     ), pair as (
       select c.expense_id, c.operation_id, r.id
         from charge c
        cross join lateral (values (c.purchase), (c.debited)) s (amount)
         join receipt r on r.currency = c.currency and r.amount = s.amount
          and r.bill_date between c.operation_date - ${String(DATE_SLACK_DAYS)}
                              and c.last_date + ${String(DATE_SLACK_DAYS)}
       union
       select c.expense_id, c.operation_id, r.id
         from charge c
         join receipt r on r.currency = c.currency
          and r.bill_date = c.operation_date
          and c.purchase between r.amount and r.amount * ${MOST_CHARGED}
     )
     select ${CANDIDATE_COLUMNS}, ${chargeColumns('e')}
       from ${CANDIDATE_TABLES}
       join pair p on p.id = b.id
       join bills e on e.id = p.expense_id
       join bank_transactions t on t.id = p.operation_id
      where ${IS_FREE} and ${isNotDismissed('e.id', 'b.id')}`,
    [householdId, ...days, householdId, ...days],
  );
  return rate(rows, toCandidateRow).map(({ raw, match }) => ({
    bankBillId: raw.expense_id,
    otherId: raw.id,
    match,
  }));
}

interface Rated {
  raw: RawCandidate & RawCharge;
  match: RealMatch;
}

/** The pairs of `rows` the matcher takes, the nearest day first. */
function rate(
  rows: (RawCandidate & RawCharge)[],
  billOf: (row: RawCandidate) => BillToMatch,
): Rated[] {
  const keyOf = cachedNameKey();
  return rows
    .flatMap((raw): Rated[] => {
      const charge = toCharge(raw);
      const bill = billOf(raw);
      const match = ratePair(
        { charge, key: keyOf(charge.raw_merchant) },
        { bill, key: keyOf(bill.market_name) },
      );
      return isReal(match) ? [{ raw, match }] : [];
    })
    .toSorted((a, b) => a.match.day_distance - b.match.day_distance);
}

function toHit({ raw, match }: Rated): BankHit {
  return { row: toCandidateRow(raw), match, untouched: isUntouched(raw) };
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
