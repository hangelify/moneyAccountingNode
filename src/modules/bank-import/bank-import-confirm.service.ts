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
import { uuids } from '../../common/utils/uuid-array';
import { BankImport } from '../../entities/bank-import.entity';
import {
  BANK_TRANSACTIONS_BANK_TX_ID_UNIQUE,
  BANK_TRANSACTIONS_FINGERPRINT_UNIQUE,
  BankTransaction,
} from '../../entities/bank-transaction.entity';
import type { Bill } from '../../entities/bill.entity';
import { BankImportStatus } from '../../types/bank-import-status.enum';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import type { Currency } from '../../types/currency.enum';
import { BankBillService, rejectRows } from '../bill';
import { MarketService } from '../market';
import {
  errorLabel,
  importNotFound,
  importNotPending,
} from './bank-import.errors';
import { countByStatus, toImportDto } from './bank-import.mapper';
import { BankTransactionDedupService } from './bank-transaction-dedup.service';
import { type ConfirmPlan, planConfirm } from './confirm-plan';
import type { BankImportDto } from './dto/bank-import-response.dto';
import {
  ImportAction,
  type ImportDecisionDto,
  type ImportShopDto,
} from './dto/confirm-bank-import.dto';
import { shopTexts } from './pending-import';
import { planShopChoices, type ShopChoices } from './shop-choices';

const MAX_ATTEMPTS = 3;

/** Rows whose operation another row of the household holds as a bill. */
const SPENT = `
  select t.id from bank_transactions t
  where t.id = any(?::uuid[]) and exists (
    select 1 from bank_transactions o
    where o.household_id = t.household_id and o.id <> t.id
      and o.status in ('created', 'linked')
      and (o.id = t.duplicate_of_id or o.bank_tx_id = t.bank_tx_id
           or (o.bank_tx_id is null and t.bank_tx_id is null
               and o.fingerprint = t.fingerprint))
  )`;

interface Confirmation {
  householdId: string;
  userId: string;
  importId: string;
  decisions: ImportDecisionDto[];
  /** The household's shops the user chose for unknown ones. */
  shops?: ImportShopDto[] | null;
}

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
    private readonly dedup: BankTransactionDedupService,
    private readonly markets: MarketService,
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

    const plan = await this.plan(tx, importId, rows, args.decisions);
    const bills = await this.apply(tx, args, rows, plan);
    found.status = BankImportStatus.CONFIRMED;
    found.confirmed_at = new Date();
    await tx.flush();
    return { answer: answer(), currency, bills };
  }

  private async plan(
    tx: EntityManager,
    importId: string,
    rows: BankTransaction[],
    decisions: ImportDecisionDto[],
  ): Promise<ConfirmPlan> {
    const before = new Map(rows.map(({ id, status }) => [id, status]));
    // Another statement may have been confirmed since the upload.
    await this.dedup.markAlreadyImported(tx, importId);
    const spent = await findSpent(
      tx,
      decisions
        .filter(
          ({ action, transaction_id: id }) =>
            action === ImportAction.RESTORE && before.has(id),
        )
        .map(({ transaction_id }) => transaction_id),
    );
    return planConfirm(rows, before, spent, decisions);
  }

  /** Writes the bills and the outcome of the rows; 400 with every error. */
  private async apply(
    tx: EntityManager,
    args: Confirmation,
    rows: BankTransaction[],
    plan: ConfirmPlan,
  ): Promise<Bill[]> {
    const { householdId, userId } = args;
    const expenses = plan.expenses.map(({ expense }) => expense);
    const checked = await this.bills.check(tx, householdId, expenses);
    const chosen = await this.planShops(tx, args, rows, plan);
    const errors = [
      ...[...plan.errors, ...checked.errors].toSorted(
        (a, b) => a.index - b.index,
      ),
      ...chosen.errors,
    ];
    if (errors.length > 0) rejectRows(errors);
    // Before the bills, which find their shops by these names.
    if (chosen.links.length > 0) {
      await this.markets.linkNames(tx, householdId, chosen.links);
    }
    const bills = await this.bills.create(
      tx,
      { householdId, userId, refused: plan.refused },
      expenses,
      checked,
    );
    for (const [position, { row }] of plan.expenses.entries()) {
      row.status = BankTransactionStatus.CREATED;
      row.bill = bills[position];
      row.duplicate_of = null;
    }
    for (const row of plan.skipped) {
      row.status = BankTransactionStatus.SKIPPED_BY_USER;
      row.duplicate_of = null;
    }
    return bills;
  }

  /** What the chosen shops are to remember; it stays true until `tx` ends. */
  private async planShops(
    tx: EntityManager,
    { householdId, shops: choices }: Confirmation,
    rows: BankTransaction[],
    { expenses }: ConfirmPlan,
  ): Promise<ShopChoices> {
    if (!choices?.length) return { links: [], errors: [] };
    await this.markets.lockNames(tx, householdId);
    const texts = shopTexts(rows);
    return planShopChoices({
      rows,
      shops: await this.markets.findByNames(householdId, texts, tx),
      live: await this.markets.holdLive(
        tx,
        householdId,
        choices.map(({ market_id }) => market_id),
      ),
      billed: new Set(expenses.map(({ row }) => row.id)),
      choices,
    });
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

async function findSpent(
  tx: EntityManager,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = (await tx
    .getConnection()
    .execute(SPENT, [uuids(ids)], 'all', tx.getTransactionContext())) as {
    id: string;
  }[];
  return new Set(rows.map(({ id }) => id));
}

function isLostRace(err: unknown): boolean {
  const { constraint } = err as { constraint?: string };
  return (
    err instanceof UniqueConstraintViolationException &&
    (constraint === BANK_TRANSACTIONS_FINGERPRINT_UNIQUE ||
      constraint === BANK_TRANSACTIONS_BANK_TX_ID_UNIQUE)
  );
}
