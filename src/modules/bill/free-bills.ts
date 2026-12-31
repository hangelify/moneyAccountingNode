export const IS_CONFIRMED = `b.status = 'confirmed' and b.deleted_at is null`;

/**
 * Whether a bank operation is on the bill or on a live duplicate of it,
 * whichever household's statement that came with. `billId` is an SQL
 * expression used twice.
 */
export const hasOperation = (billId: string): string => `(
   exists (
     select 1 from bank_transactions t
     where  t.bill_id = ${billId} and t.status in ('created', 'linked')
   )
   or exists (
     select 1 from bills d
     join   bank_transactions t on t.bill_id = d.id
     where  d.duplicate_of_id = ${billId} and d.deleted_at is null
       and  t.status in ('created', 'linked')
   ))`;

/** A bill `b` that may get a bank operation: a live confirmed one with none. */
export const IS_FREE = `${IS_CONFIRMED} and not ${hasOperation('b.id')}`;
