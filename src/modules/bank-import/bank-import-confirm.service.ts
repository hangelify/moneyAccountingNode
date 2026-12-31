import {
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  EntityManager,
  LockMode,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';
import { BankImport } from '../../entities/bank-import.entity';
import {
  BANK_TRANSACTIONS_BANK_TX_ID_UNIQUE,
  BANK_TRANSACTIONS_FINGERPRINT_UNIQUE,
  BankTransaction,
} from '../../entities/bank-transaction.entity';
import type { Bill } from '../../entities/bill.entity';
import { BankImportStatus } from '../../types/bank-import-status.enum';
import type { Currency } from '../../types/currency.enum';
import { BankBillService } from '../bill';
import {
  errorLabel,
  importNotFound,
  importNotPending,
} from './bank-import.errors';
import { countByStatus, toImportDto } from './bank-import.mapper';
import { type Confirmation, ConfirmPlanner } from './confirm-planner.service';
import { ConfirmWriter } from './confirm-writer.service';
import type { BankImportDto } from './dto/bank-import-response.dto';

const MAX_ATTEMPTS = 3;

interface Confirmed {
  answer: BankImportDto;
  currency: Currency;
  /** The new bills; none when the import was confirmed before. */
  bills: Bill[];
}

/**
 * Turns a pending statement into bills by the user's decisions, all or
 * nothing (HAN-81). The bank's text may name people, so it never gets into a
 * log or an error.
 */
@Injectable()
export class BankImportConfirmService {
  private readonly log = new Logger(BankImportConfirmService.name);

  constructor(
    private readonly em: EntityManager,
    private readonly bills: BankBillService,
    private readonly planner: ConfirmPlanner,
    private readonly writer: ConfirmWriter,
  ) {}

  /** A confirmed import answers as it is now: the decisions and shops do nothing. */
  async confirm(args: Confirmation): Promise<BankImportDto> {
    const { answer, currency, bills } = await this.write(args);
    // The answer does not wait for the rate API; this never rejects.
    void this.bills.saveRates(currency, bills);
    return answer;
  }

  /** Tries again when another import turned the same operation into a bill. */
  private async write(args: Confirmation): Promise<Confirmed> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.em
          .fork()
          .transactional((tx) => this.attempt(tx, args));
      } catch (err) {
        if (err instanceof HttpException) throw err;
        if (isLostRace(err) && attempt < MAX_ATTEMPTS) continue;
        // Not the message: the one of the database may quote the row.
        this.log.error(
          `Bank import ${args.importId} was not confirmed: ${errorLabel(err)}`,
        );
        // Without a cause, which would bring that message along.
        throw new InternalServerErrorException(
          'The statement could not be confirmed',
        );
      }
    }
  }

  private async attempt(
    tx: EntityManager,
    args: Confirmation,
  ): Promise<Confirmed> {
    const { householdId, importId } = args;
    const currency = await lockHousehold(tx, householdId);
    const found = await tx.findOne(
      BankImport,
      { id: importId, household: householdId },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    );
    if (!found) throw importNotFound(importId);
    // Apart from the lock: an outer join cannot be locked.
    await tx.populate(found, ['created_by']);
    const rows = await tx.find(
      BankTransaction,
      { import: importId },
      { orderBy: { row_index: 'asc' } },
    );
    const answer = (): BankImportDto => toImportDto(found, countByStatus(rows));
    if (found.status === BankImportStatus.CONFIRMED) {
      return { answer: answer(), currency, bills: [] };
    }
    if (found.status !== BankImportStatus.PENDING) {
      throw importNotPending(
        found.status,
        `A ${found.status} import cannot be confirmed`,
      );
    }

    const plan = await this.planner.plan(tx, args, rows);
    const bills = await this.writer.apply(tx, args, rows, plan);
    found.status = BankImportStatus.CONFIRMED;
    found.confirmed_at = new Date();
    await tx.flush();
    return { answer: answer(), currency, bills };
  }
}

/**
 * The currency of a live household, locked as its delete locks it: the two
 * wait for each other, and so do two confirmations.
 */
async function lockHousehold(
  tx: EntityManager,
  householdId: string,
): Promise<Currency> {
  const [household] = (await tx.getConnection().execute(
    `select currency from households
     where id = ? and deleted_at is null for no key update`,
    [householdId],
    'all',
    tx.getTransactionContext(),
  )) as { currency: Currency }[];
  if (!household) {
    throw new NotFoundException(`Household with ID ${householdId} not found`);
  }
  return household.currency;
}

function isLostRace(err: unknown): boolean {
  const { constraint } = err as { constraint?: string };
  return (
    err instanceof UniqueConstraintViolationException &&
    (constraint === BANK_TRANSACTIONS_FINGERPRINT_UNIQUE ||
      constraint === BANK_TRANSACTIONS_BANK_TX_ID_UNIQUE)
  );
}
