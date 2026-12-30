import { type EntityManager, LoadStrategy } from '@mikro-orm/core';
import { BankImport } from '../../entities/bank-import.entity';
import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankImportStatus } from '../../types/bank-import-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import { importNotFound, importNotPending } from './bank-import.errors';

/**
 * A pending import with its rows. 404 when the household has no such import;
 * 409 when it is not pending: it `refusal`, "has no preview".
 */
export async function loadPendingImport(
  em: EntityManager,
  householdId: string,
  importId: string,
  refusal: string,
): Promise<BankImport> {
  // One query: a cancel in between would leave a pending import without rows.
  const found = await em.findOne(
    BankImport,
    { id: importId, household: householdId },
    {
      populate: ['created_by', 'transactions'],
      strategy: LoadStrategy.JOINED,
    },
  );
  if (!found) throw importNotFound(importId);
  if (found.status !== BankImportStatus.PENDING) {
    throw importNotPending(found.status, `A ${found.status} import ${refusal}`);
  }
  return found;
}

/** The bank's texts of the purchases, each once. */
export function shopTexts(rows: BankTransaction[]): string[] {
  return [
    ...new Set(
      rows
        .filter(({ type }) => type === BankTransactionType.EXPENSE)
        .map(({ raw_merchant }) => raw_merchant),
    ),
  ];
}
