import type { Connection } from '@mikro-orm/core';
import type { BillBankTransactionDto } from './dto/bill-bank-transaction.dto';

/**
 * The statement row behind the bill, null when there is none (HAN-280). The
 * caller has checked that the bill is the household's.
 *
 * The bill's duplicates are read too: an operation stays on the bill it was
 * linked to when that bill is marked as a duplicate (HAN-75). A duplicate gets
 * nothing from its original.
 *
 * A moved bill leaves its statement in the old household. The new one must not
 * see the account or the bank's text, and a text of anything but an expense
 * may name a person, so the query itself hides them: they never reach the app.
 *
 * `readerId` is the user who asks: the name of the other household is for its
 * members only, and hidden the same way.
 */
export async function readBillBankTransaction(
  conn: Connection,
  householdId: string,
  billId: string,
  readerId?: string,
): Promise<BillBankTransactionDto | null> {
  const rows = (await conn.execute(
    `with source as (
       select ?::uuid as bill_id, 0 as step
       union all
       select b.id, 1 from bills b
        where b.duplicate_of_id = ? and b.status = 'duplicate'
          and b.deleted_at is null
     )
     select t.operation_date::text as operation_date,
            t.booking_date::text as booking_date,
            case when t.household_id = ? then t.account_mask end as account_mask,
            t.amount::text as amount,
            t.currency::text as currency,
            t.original_amount::text as original_amount,
            t.original_currency::text as original_currency,
            case when t.household_id = ? and t.type = 'expense'
                 then t.raw_merchant end as raw_merchant,
            t.status = 'linked' as linked,
            case when t.household_id <> ?
                 then json_build_object('id', h.id, 'name', h.name)
                 end as other_household
       from source s
       join bank_transactions t on t.bill_id = s.bill_id
       left join households h
         on h.id = t.household_id and h.deleted_at is null
        and exists (select 1 from household_members m
                     where m.household_id = h.id and m.user_id = ?)
      where t.status in ('created', 'linked')
      order by s.step, (t.household_id = ?) desc, t.operation_date,
               t.row_index, t.id
      limit 1`,
    [
      billId,
      billId,
      householdId,
      householdId,
      householdId,
      readerId ?? null,
      householdId,
    ],
  )) as BillBankTransactionDto[];
  return rows[0] ?? null;
}
