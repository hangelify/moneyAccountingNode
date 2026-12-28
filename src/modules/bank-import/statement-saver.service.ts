import { Injectable } from '@nestjs/common';
import { EntityManager } from '@mikro-orm/core';
import { BankImport } from '../../entities/bank-import.entity';
import { BankTransaction } from '../../entities/bank-transaction.entity';
import { Household } from '../../entities/household.entity';
import { BankImportService } from './bank-import.service';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';
import { classifyOperation, initialStatus } from './operation-type';
import type { ParsedStatement } from './statement/parsed-statement';
import { fingerprintRows } from './transaction-fingerprint';

/** Saves what was read from a statement, all of it or nothing. */
@Injectable()
export class StatementSaver {
  constructor(
    private readonly em: EntityManager,
    private readonly imports: BankImportService,
    private readonly dedup: BankTransactionDedupService,
  ) {}

  /**
   * Makes the import pending, with its rows and warnings, in a transaction of
   * its own. Saves nothing when the import was cancelled meanwhile.
   */
  async save(
    householdId: string,
    importId: string,
    { bank, operations, warnings }: ParsedStatement,
  ): Promise<void> {
    await this.em.fork().transactional(async (tx) => {
      const read = { bank, warnings };
      if (!(await this.imports.finishParsing(tx, importId, read))) return;
      const fingerprints = fingerprintRows(bank, operations);
      for (const [index, operation] of operations.entries()) {
        const type = classifyOperation(bank, operation);
        tx.persist(
          Object.assign(new BankTransaction(), operation, {
            household: tx.getReference(Household, householdId),
            import: tx.getReference(BankImport, importId),
            row_index: index,
            fingerprint: fingerprints[index],
            type,
            status: initialStatus(type),
          }),
        );
      }
      await this.dedup.markAlreadyImported(tx, importId);
    });
  }
}
