import { Injectable } from '@nestjs/common';
import type { EntityManager } from '@mikro-orm/core';
import { uuids } from '../../common/utils/uuid-array';
import { Bill } from '../../entities/bill.entity';
import {
  assignBills,
  type BankMatch,
  type CandidateBill,
  type ChargeToMatch,
} from './bank-bill-assign';
import { DATE_SLACK_DAYS } from './bank-bill-match';
import { dismissPairs } from './bill-dismissals';
import { BillDuplicatesService } from './bill-duplicates.service';

const IS_CONFIRMED = `b.status = 'confirmed' and b.deleted_at is null`;

/**
 * A bill `b` that may get a bank operation: a live confirmed one with no
 * operation on it or on a live duplicate of it, whichever household's
 * statement that came with.
 */
const IS_FREE = `${IS_CONFIRMED}
   and not exists (
     select 1 from bank_transactions t
     where  t.bill_id = b.id and t.status in ('created', 'linked')
   )
   and not exists (
     select 1 from bills d
     join   bank_transactions t on t.bill_id = d.id
     where  d.duplicate_of_id = b.id and d.deleted_at is null
       and  t.status in ('created', 'linked')
   )`;

/** A bill `b` the charges may match; needs the parameters of `daysOf`. */
const IS_LIKELY = `b.source in ('photo', 'manual') and b.bill_date between ?::date - ${String(DATE_SLACK_DAYS)}
                       and ?::date + ${String(DATE_SLACK_DAYS)}`;

type RawBill = Omit<CandidateBill, 'amount'> & { amount: string };

/** Links the operations of a bank statement to bills entered before (HAN-80). */
@Injectable()
export class BankLinkService {
  constructor(private readonly duplicates: BillDuplicatesService) {}

  /**
   * The free bill each charge matches, by the charge's id; `charges` are in
   * the order of the statement. One query, none without charges.
   */
  async findMatches(
    em: EntityManager,
    householdId: string,
    charges: ChargeToMatch[],
  ): Promise<Map<string, BankMatch>> {
    const days = daysOf(charges);
    if (!days) return new Map();
    return assignBills(
      charges,
      await this.readFree(em, householdId, IS_LIKELY, days),
    );
  }

  /**
   * Locks, by id, the household's bills that may match `charges` and those of
   * `billIds`, and returns the free ones. They stay so until `em`'s
   * transaction ends.
   */
  async lockFree(
    em: EntityManager,
    householdId: string,
    charges: ChargeToMatch[],
    billIds: string[],
  ): Promise<CandidateBill[]> {
    if (charges.length === 0 && billIds.length === 0) return [];
    const locked = await run<{ id: string }>(
      em,
      `select b.id from bills b
       where  b.household_id = ? and ${IS_CONFIRMED}
         and  ((${IS_LIKELY}) or b.id = any(?::uuid[]))
       order  by b.id
       for    update`,
      [householdId, ...(daysOf(charges) ?? [null, null]), uuids(billIds)],
    );
    // Apart from the lock, which does not see what it waited for: another
    // statement may have linked the bill or its duplicate.
    return this.readFree(em, householdId, 'b.id = any(?::uuid[])', [
      uuids(locked.map(({ id }) => id)),
    ]);
  }

  /** Writes the bills that got an operation, which raises the budget's revision. */
  async touch(em: EntityManager, billIds: string[]): Promise<void> {
    if (billIds.length === 0) return;
    // Not now(): the transaction may have waited for an edit of the bill.
    await run(
      em,
      'update bills set updated_at = clock_timestamp() where id = any(?::uuid[])',
      [uuids(billIds)],
    );
  }

  /** Which of these are bills of the household, by id; true for a live one. */
  async ofHousehold(
    em: EntityManager,
    householdId: string,
    billIds: string[],
  ): Promise<Map<string, boolean>> {
    if (billIds.length === 0) return new Map();
    const rows = await run<{ id: string; live: boolean }>(
      em,
      `select id, deleted_at is null as live from bills
       where  household_id = ? and id = any(?::uuid[])`,
      [householdId, uuids(billIds)],
    );
    return new Map(rows.map(({ id, live }) => [id, live]));
  }

  /** The bills of each pair are not suggested as duplicates any more. */
  refuse(
    em: EntityManager,
    by: { householdId: string; userId: string },
    pairs: [string, string][],
  ): Promise<void> {
    return dismissPairs(em, by, pairs);
  }

  /**
   * Makes each bill a duplicate of the bank bill made from its operation; its
   * own duplicates follow. The bills are locked by `lockFree`.
   */
  async replace(
    em: EntityManager,
    householdId: string,
    pairs: { billId: string; bankBillId: string }[],
  ): Promise<void> {
    for (const { billId, bankBillId } of pairs) {
      const bill = await em.findOneOrFail(Bill, {
        id: billId,
        household: householdId,
      });
      await this.duplicates.linkAsDuplicate(em, bill, bankBillId, householdId);
    }
    await em.flush();
  }

  private async readFree(
    em: EntityManager,
    householdId: string,
    condition: string,
    params: unknown[],
  ): Promise<CandidateBill[]> {
    const rows = await run<RawBill>(
      em,
      `select b.id, b.amount::text as amount, b.currency::text as currency,
              b.bill_date::text as bill_date, b.market_id,
              coalesce(m.name, b.market_name_raw) as market_name,
              b.source::text as source, u.first_name as created_by_name
       from   bills b
       left   join markets m on m.id = b.market_id
       left   join users u on u.id = b.created_by_user_id
       where  b.household_id = ? and ${condition} and ${IS_FREE}`,
      [householdId, ...params],
    );
    return rows.map((row) => ({ ...row, amount: Number(row.amount) }));
  }
}

/** From the earliest operation to the latest booking; nothing without charges. */
function daysOf(charges: ChargeToMatch[]): [string, string] | undefined {
  let days: [string, string] | undefined;
  for (const { operation_date, booking_date } of charges) {
    for (const day of [operation_date, booking_date ?? operation_date]) {
      const [first, last] = days ?? [day, day];
      days = [day < first ? day : first, day > last ? day : last];
    }
  }
  return days;
}

/** In the transaction of `em`, when it has one. */
async function run<T>(
  em: EntityManager,
  query: string,
  params: unknown[],
): Promise<T[]> {
  return (await em
    .getConnection()
    .execute(query, params, 'all', em.getTransactionContext())) as T[];
}
