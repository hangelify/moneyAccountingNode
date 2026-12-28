import { Injectable } from '@nestjs/common';
import type { EntityManager } from '@mikro-orm/core';
import { BankTransaction } from '../../entities/bank-transaction.entity';

/**
 * Marks the undecided rows of one import that a confirmed import of the same
 * household and bank already holds. An original that became a bill wins: the
 * others may have been skipped or deleted since.
 *
 * Written for its plan: the import's rows are fresh, so the planner expects
 * a handful and picks nested loops. Two joins instead of one `or`, the date
 * (part of the fingerprint) and `not materialized` let those loops use the
 * index on household and date instead of comparing every pair of rows.
 */
const MARK_SQL = `
  with own as (
    select t.id, t.household_id, i.bank, t.operation_date, t.bank_tx_id,
           t.fingerprint
    from bank_transactions t
    join bank_imports i on i.id = t.import_id
    where t.import_id = ? and t.status in ('new', 'skipped')
  ), original as not materialized (
    select o.id, o.household_id, i.bank, o.operation_date, o.bank_tx_id,
           o.fingerprint, o.status, i.confirmed_at
    from bank_transactions o
    join bank_imports i on i.id = o.import_id
    where o.import_id <> ?
      and i.status = 'confirmed'
      and o.status <> 'already_imported'
  ), candidate as (
    select own.id, original.id as original_id, original.status,
           original.confirmed_at
    from own join original using (household_id, bank, bank_tx_id)
    where own.bank_tx_id is not null
    union all
    select own.id, original.id, original.status, original.confirmed_at
    from own
    join original using (household_id, bank, operation_date, fingerprint)
    where own.bank_tx_id is null or original.bank_tx_id is null
  ), match as (
    select distinct on (id) id, original_id
    from candidate
    order by id, (status in ('created', 'linked')) desc, confirmed_at desc,
             original_id
  )
  update bank_transactions t
  set status = 'already_imported', duplicate_of_id = match.original_id
  from match
  where t.id = match.id and t.status in ('new', 'skipped')
  returning t.id
`;

/** Recognizes transactions that came with an earlier statement (HAN-67). */
@Injectable()
export class BankTransactionDedupService {
  /**
   * Marks the import's rows that a confirmed import already holds as
   * already_imported, links them to their originals and returns how many it
   * marked. Rows with an outcome (a bill, skipped by the user) stay as they
   * are, so it can be called again.
   *
   * Call it once the rows are saved, and again when the import is being
   * confirmed: another statement may have been confirmed in between. Runs in
   * `tx`'s transaction and flushes it.
   */
  async markAlreadyImported(
    tx: EntityManager,
    importId: string,
  ): Promise<number> {
    await tx.flush();
    const marked = (await tx
      .getConnection()
      .execute(
        MARK_SQL,
        [importId, importId],
        'all',
        tx.getTransactionContext(),
      )) as { id: string }[];
    if (marked.length > 0) {
      // The caller may hold these rows as "new" and would create their bills.
      await tx.find(
        BankTransaction,
        { id: { $in: marked.map(({ id }) => id) } },
        { refresh: true },
      );
    }
    return marked.length;
  }
}
