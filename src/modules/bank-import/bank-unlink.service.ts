import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EntityManager } from '@mikro-orm/core';
import { withRetries } from '../../common/utils/deadlock';
import { lockHousehold } from '../../common/utils/lock-household';
import { BankTransaction } from '../../entities/bank-transaction.entity';
import type { Bill } from '../../entities/bill.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import type { Currency } from '../../types/currency.enum';
import { BankBillService, type BankExpense, BankLinkService } from '../bill';
import { hiddenError } from './bank-import.errors';
import { toExpense } from './confirm-plan';

interface UnlinkArgs {
  householdId: string;
  userId: string;
  billId: string;
}

/** A linked row and the bill that holds it. */
interface Linked {
  row_id: string;
  bill_id: string;
  /** Of that bill, when it is a duplicate itself. */
  original_id: string | null;
}

/**
 * Undoes a link of a bank operation to a bill (HAN-288). The bank's text may
 * name people, so it never gets into a log or an error.
 */
@Injectable()
export class BankUnlinkService {
  private readonly log = new Logger(BankUnlinkService.name);

  constructor(
    private readonly em: EntityManager,
    private readonly bills: BankBillService,
    private readonly links: BankLinkService,
  ) {}

  /**
   * Makes the operation linked to the bill, or to its live duplicate, a bank
   * expense of its own in the bill's household. The statement may be of
   * another household, which is neither checked nor locked.
   */
  async unlink(args: UnlinkArgs): Promise<void> {
    try {
      const { currency, bills } = await withRetries(() =>
        this.em.fork().transactional((tx) => this.write(tx, args)),
      );
      // The answer does not wait for the rate API; this never rejects.
      void this.bills.saveRates(currency, bills);
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw hiddenError(this.log, err, {
        logged: `The operation of bill ${args.billId} was not unlinked`,
        answered: 'The operation could not be unlinked',
      });
    }
  }

  private async write(
    tx: EntityManager,
    { householdId, userId, billId }: UnlinkArgs,
  ): Promise<{ currency: Currency; bills: Bill[] }> {
    const currency = await lockHousehold(tx, householdId);
    const linked = await lockLinked(tx, householdId, billId);
    const row = await tx.findOneOrFail(BankTransaction, linked.row_id);
    const expenses = [expenseOf(row, householdId)];
    const by = { householdId, userId };
    const checked = await this.bills.check(tx, householdId, expenses);
    const bills = await this.bills.create(tx, by, expenses, checked);
    const [bill] = bills;
    if (!bill) throw new Error('No bill was created');

    row.status = BankTransactionStatus.CREATED;
    row.bill = bill;
    await tx.flush();
    const holders = [linked.bill_id, linked.original_id ?? []].flat();
    await this.links.touch(tx, [...new Set([billId, linked.bill_id])]);
    await this.links.refuse(
      tx,
      by,
      holders.map((holder) => [bill.id, holder]),
    );
    return { currency, bills };
  }
}

function expenseOf(row: BankTransaction, householdId: string): BankExpense {
  const expense = toExpense(row, null);
  // The suggestion is a category of the statement's household.
  return row.household.id === householdId
    ? expense
    : { ...expense, suggested: undefined };
}

/**
 * Locks the bill, its original and its live duplicates, then the linked operation that the
 * bill shows, in the order of `readBillBankTransaction`.
 */
async function lockLinked(
  tx: EntityManager,
  householdId: string,
  billId: string,
): Promise<Linked> {
  const run = <T>(query: string, params: unknown[]): Promise<T[]> =>
    tx
      .getConnection()
      .execute(query, params, 'all', tx.getTransactionContext()) as Promise<
      T[]
    >;

  // The original first, as its delete locks them. A duplicate's original is
  // needed too: the refused pair refers to it.
  const bills = await run<{ id: string }>(
    `select id from bills
     where  household_id = ? and deleted_at is null
       and  (id = ? or (duplicate_of_id = ? and status = 'duplicate')
             or id = (select duplicate_of_id from bills where id = ?))
     order  by duplicate_of_id is not null, id
     for    update`,
    [householdId, billId, billId, billId],
  );
  if (!bills.some(({ id }) => id === billId)) {
    throw new NotFoundException(`Bill with ID ${billId} not found`);
  }
  // Apart from the lock on the bills, which does not see what it waited for.
  // No key update: an upload that refers to the row does not wait.
  const [linked] = await run<Linked>(
    `select t.id as row_id, b.id as bill_id, b.duplicate_of_id as original_id
     from   bills b
     join   bank_transactions t on t.bill_id = b.id
     where  t.status = 'linked' and b.deleted_at is null
       and  (b.id = ? or (b.duplicate_of_id = ? and b.status = 'duplicate'))
     order  by (b.id = ?) desc, (t.household_id = ?) desc, t.operation_date,
               t.row_index, t.id
     limit  1
     for    no key update of t`,
    [billId, billId, billId, householdId],
  );
  if (!linked) {
    throw new BadRequestException('The bill has no linked bank operation');
  }
  return linked;
}
