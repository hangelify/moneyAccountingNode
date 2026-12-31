import { Injectable } from '@nestjs/common';
import type { EntityManager } from '@mikro-orm/core';
import {
  assignBills,
  type BankMatch,
  type CandidateBill,
  type ChargeToMatch,
} from './bank-bill-assign';
import { DATE_SLACK_DAYS } from './bank-bill-match';

/**
 * A bill `b` that may get a bank operation: a live confirmed one the user
 * entered, with no operation on it or on a live duplicate of it, whichever
 * household's statement that came with.
 */
const IS_FREE = `b.status = 'confirmed' and b.deleted_at is null
   and b.source in ('photo', 'manual')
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

/** The days a bill of the charges may have; needs the parameters of `daysOf`. */
const IN_DAYS = `b.bill_date between ?::date - ${String(DATE_SLACK_DAYS)}
                       and ?::date + ${String(DATE_SLACK_DAYS)}`;

type RawBill = Omit<CandidateBill, 'amount'> & { amount: string };

/** Links the operations of a bank statement to bills entered before (HAN-80). */
@Injectable()
export class BankLinkService {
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
      await this.readFree(em, householdId, IN_DAYS, days),
    );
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
