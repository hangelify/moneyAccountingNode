import type { EntityManager } from '@mikro-orm/core';
import type { CandidateRow } from './bill-duplicates';

/** A `CandidateRow` as it is read. */
export type RawCandidate = Omit<CandidateRow, 'amount'> & { amount: string };

/** Of a bill `b` in `CANDIDATE_TABLES`. */
export const CANDIDATE_COLUMNS = `b.id, b.amount::text AS amount, b.currency::text AS currency,
              b.bill_date::text AS bill_date, b.market_id,
              COALESCE(m.name, b.market_name_raw) AS market_name,
              b.fiscal_register_id, b.fiscal_receipt_number,
              to_char(b.purchase_time, 'HH24:MI') AS purchase_time,
              to_char(b.created_at AT TIME ZONE 'UTC',
                      'YYYY-MM-DD"T"HH24:MI:SS.US') AS created_at,
              u.first_name AS created_by_name, b.source::text AS source`;

export const CANDIDATE_TABLES = `bills b
         LEFT JOIN markets m ON m.id = b.market_id
         LEFT JOIN users u ON u.id = b.created_by_user_id`;

/** A bill (`b`) as a `CandidateRow`; the caller adds the WHERE. */
export const CANDIDATE_SELECT = `SELECT ${CANDIDATE_COLUMNS} FROM ${CANDIDATE_TABLES}`;

/** Only the fields of a candidate: a row may have been read with others. */
export function toCandidateRow(r: RawCandidate): CandidateRow {
  return {
    id: r.id,
    amount: Number(r.amount),
    currency: r.currency,
    bill_date: r.bill_date,
    market_id: r.market_id,
    market_name: r.market_name,
    fiscal_register_id: r.fiscal_register_id,
    fiscal_receipt_number: r.fiscal_receipt_number,
    purchase_time: r.purchase_time,
    created_at: r.created_at,
    created_by_name: r.created_by_name,
    source: r.source,
  };
}

/** Runs a query in the transaction of `em`, when it has one. */
export async function runSql<T>(
  em: EntityManager,
  query: string,
  params: unknown[],
): Promise<T[]> {
  return (await em
    .getConnection()
    .execute(query, params, 'all', em.getTransactionContext())) as T[];
}
