import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  EntityManager,
  LockMode,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';
import { uuids } from '../../common/utils/uuid-array';
import {
  BANK_IMPORTS_FILE_UNIQUE,
  BankImport,
} from '../../entities/bank-import.entity';
import { BankTransaction } from '../../entities/bank-transaction.entity';
import { Household } from '../../entities/household.entity';
import { User } from '../../entities/user.entity';
import type { BankCode } from '../../types/bank-code.enum';
import type { BankImportErrorCode } from '../../types/bank-import-error.enum';
import { BankImportStatus } from '../../types/bank-import-status.enum';
import type { BankStatementFormat } from '../../types/bank-statement-format.enum';
import type { StatementWarning } from '../../types/bank-statement-warning';
import type { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import {
  noRows,
  type RowCounts,
  toImportDto,
  toTransactionDto,
} from './bank-import.mapper';
import { clearedWarnings } from './cleared-bank-text';
import type {
  BankImportDetailDto,
  BankImportDto,
} from './dto/bank-import-response.dto';

const CANCELLABLE = [BankImportStatus.PROCESSING, BankImportStatus.PENDING];

const CANCEL = `
  update bank_imports i
  set status = 'cancelled', warnings = ${clearedWarnings('i')}
  where i.id = ?`;

interface NewImport {
  householdId: string;
  userId: string;
  format: BankStatementFormat;
  /** sha256 (hex) of the file. */
  fileSha256: string;
}

/**
 * The states of a bank statement import (HAN-68):
 * processing → pending | failed, processing | pending → cancelled.
 * Confirming a pending import is HAN-81.
 */
@Injectable()
export class BankImportService {
  constructor(private readonly em: EntityManager) {}

  /**
   * Starts an import, in a transaction of its own. A file whose import is
   * under way or confirmed is a 409 naming that import; two uploads at once
   * are told apart by the unique index.
   */
  async create(args: NewImport): Promise<{ id: string }> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.insert(args);
      } catch (err) {
        if (!isRepeatedFile(err)) throw err;
        await this.refuseRepeatedFile(args);
        // Nobody holds the file any more: its import was cancelled meanwhile.
        if (attempt > 1) throw err;
      }
    }
  }

  /**
   * The statement has been read: processing → pending, with its bank and
   * warnings. Call it in the
   * transaction that saves the rows, before saving them. False means the
   * import is no longer processing (the user cancelled it): drop the result.
   */
  finishParsing(
    tx: EntityManager,
    importId: string,
    read: { bank: BankCode; warnings: StatementWarning[] },
  ): Promise<boolean> {
    return leaveProcessing(tx, importId, {
      status: BankImportStatus.PENDING,
      bank: read.bank,
      warnings: read.warnings,
    });
  }

  /**
   * The statement could not be read: processing → failed, with the bank when it
   * was recognized. False when the
   * import is no longer processing; it stays as it is. Runs in a transaction
   * of its own: call it after the one that called finishParsing has rolled
   * back, or the two wait for each other forever.
   */
  markFailed(
    importId: string,
    code: BankImportErrorCode,
    bank: BankCode | null,
  ): Promise<boolean> {
    return leaveProcessing(this.em.fork(), importId, {
      status: BankImportStatus.FAILED,
      error_code: code,
      bank,
    });
  }

  /**
   * Cancels an import nobody confirmed and deletes its rows and the text of
   * its warnings at once: they hold personal data. Cancelling it again changes nothing.
   */
  async cancel(householdId: string, importId: string): Promise<void> {
    await this.em.fork().transactional(async (tx) => {
      const found = await tx.findOne(
        BankImport,
        { id: importId, household: householdId },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      );
      if (!found) throw importNotFound(importId);
      if (found.status === BankImportStatus.CANCELLED) return;
      if (!CANCELLABLE.includes(found.status)) {
        throw new ConflictException({
          statusCode: 409,
          message: `A ${found.status} import cannot be cancelled`,
          reason: 'not_cancellable',
          status: found.status,
        });
      }
      await tx
        .getConnection()
        .execute(CANCEL, [importId], 'run', tx.getTransactionContext());
      await tx.nativeDelete(BankTransaction, { import: importId });
    });
  }

  /** The household's imports, newest first, without cancelled ones. */
  async list(householdId: string): Promise<BankImportDto[]> {
    const em = this.em.fork();
    const imports = await em.find(
      BankImport,
      { household: householdId, status: { $ne: BankImportStatus.CANCELLED } },
      { populate: ['created_by'], orderBy: { created_at: 'desc', id: 'asc' } },
    );
    const counts = await countRows(
      em,
      imports.map(({ id }) => id),
    );
    return imports.map((found) =>
      toImportDto(found, counts.get(found.id) ?? noRows()),
    );
  }

  /** An import in any state with its rows; a cancelled one has none left. */
  async get(
    householdId: string,
    importId: string,
  ): Promise<BankImportDetailDto> {
    const em = this.em.fork();
    const found = await em.findOne(
      BankImport,
      { id: importId, household: householdId },
      { populate: ['created_by'] },
    );
    if (!found) throw importNotFound(importId);
    const rows = await em.find(
      BankTransaction,
      { import: importId },
      { orderBy: { row_index: 'asc' } },
    );
    const counts = noRows();
    for (const row of rows) counts[row.status]++;
    return Object.assign(toImportDto(found, counts), {
      transactions: rows.map(toTransactionDto),
    });
  }

  private async insert(args: NewImport): Promise<{ id: string }> {
    const em = this.em.fork();
    const created = new BankImport();
    created.household = em.getReference(Household, args.householdId);
    created.created_by = em.getReference(User, args.userId);
    created.format = args.format;
    created.file_sha256 = args.fileSha256;
    em.persist(created);
    await em.flush();
    return { id: created.id };
  }

  /** Throws the 409 while another import holds the file. */
  private async refuseRepeatedFile(args: NewImport): Promise<void> {
    const holder = await this.em.fork().findOne(BankImport, {
      household: args.householdId,
      file_sha256: args.fileSha256,
      status: { $nin: [BankImportStatus.CANCELLED, BankImportStatus.FAILED] },
    });
    if (!holder) return;
    throw new ConflictException({
      statusCode: 409,
      message: 'This file has already been imported',
      reason: 'file_already_imported',
      import_id: holder.id,
      status: holder.status,
    });
  }
}

/** The rows of each import by status; an import without rows is missing. */
async function countRows(
  em: EntityManager,
  importIds: string[],
): Promise<Map<string, RowCounts>> {
  const rows = (await em.getConnection().execute(
    `select import_id, status, count(*)::int as n
     from bank_transactions
     where import_id = any(?::uuid[])
     group by import_id, status`,
    [uuids(importIds)],
  )) as { import_id: string; status: BankTransactionStatus; n: number }[];
  const counts = new Map<string, RowCounts>();
  for (const { import_id, status, n } of rows) {
    const ofImport = counts.get(import_id) ?? noRows();
    ofImport[status] = n;
    counts.set(import_id, ofImport);
  }
  return counts;
}

/** One conditional UPDATE: it waits for a cancel and then sees its result. */
async function leaveProcessing(
  em: EntityManager,
  importId: string,
  next: Partial<
    Pick<BankImport, 'status' | 'error_code' | 'bank' | 'warnings'>
  >,
): Promise<boolean> {
  const updated = await em.nativeUpdate(
    BankImport,
    { id: importId, status: BankImportStatus.PROCESSING },
    next,
  );
  return updated > 0;
}

function isRepeatedFile(err: unknown): boolean {
  return (
    err instanceof UniqueConstraintViolationException &&
    (err as { constraint?: string }).constraint === BANK_IMPORTS_FILE_UNIQUE
  );
}

function importNotFound(importId: string): NotFoundException {
  return new NotFoundException(`Bank import with ID ${importId} not found`);
}
