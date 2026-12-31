import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import {
  assignBills,
  type BankExpense,
  type BankMatch,
  billedSum,
  type CandidateBill,
  type ChargeToMatch,
  type ManualBatchRowErrorDto,
} from '../bill';
import {
  ImportAction,
  type ImportDecisionDto,
  LinkMain,
} from './dto/confirm-bank-import.dto';
import { hasShop, problemsOf } from './decision-problems';
import { suggestionOf } from './shop-categories';

/** A purchase that is a bill of the household already. */
export interface PlannedLink {
  row: BankTransaction;
  bill: CandidateBill;
  /** Of the decision; null for a link by default. */
  index: number | null;
  /** With bank the row has an expense too, which replaces the bill. */
  main: LinkMain;
}

interface PlannedExpense {
  row: BankTransaction;
  expense: BankExpense;
  /** The live bill the user said it is not. */
  refusedBillId?: string;
  /** The bill that becomes the duplicate of the new one. */
  replacedBillId?: string;
}

export interface ConfirmPlan {
  /** In the order of the statement, as links. */
  expenses: PlannedExpense[];
  links: PlannedLink[];
  skipped: BankTransaction[];
  /** The bank's texts of the purchases whose category the user refused, those that become no bill too. */
  refused: string[];
  errors: ManualBatchRowErrorDto[];
}

interface Statement {
  /** The import's rows, after the second search for duplicates. */
  rows: BankTransaction[];
  /** The status of each row ahead of that search, by id. */
  before: Map<string, BankTransactionStatus>;
  /** Ids of the rows whose operation is a bill already. */
  spent: Set<string>;
  decisions: ImportDecisionDto[];
  /** The new purchases among `rows`, in the order of the statement. */
  charges: ChargeToMatch[];
  /** The household's bills that may get an operation: the likely ones and those of the decisions. */
  bills: CandidateBill[];
  /** The bills of `refused_bill_id` that are the household's, by id; false for a deleted one. */
  refusable: Map<string, boolean>;
}

interface CheckedDecision {
  index: number;
  decision: ImportDecisionDto;
  valid: boolean;
}

const { NEW } = BankTransactionStatus;

/**
 * What each row of a statement becomes (HAN-81). A purchase without a
 * decision is linked to the bill it surely is, unless a decision links that
 * bill (HAN-288). The messages leave the bank's text out: it may name a
 * person.
 */
export function planConfirm(statement: Statement): ConfirmPlan {
  const { rows, decisions, charges, bills, refusable } = statement;
  const { decided, free, taken, errors } = checkDecisions(statement);
  const matches = assignBills(
    charges.filter(({ id }) => !decided.has(id)),
    bills.filter(({ id }) => !taken.has(id)),
  );

  const plan: ConfirmPlan = {
    expenses: [],
    links: [],
    skipped: [],
    refused: refusedTexts(rows, decisions),
    errors,
  };
  for (const row of rows.toSorted((a, b) => a.row_index - b.row_index)) {
    const { index = null, decision, valid = true } = decided.get(row.id) ?? {};
    if (!valid) continue;
    if (decision?.action === ImportAction.SKIP) {
      plan.skipped.push(row);
      continue;
    }
    // One found again is left to the statement it came with.
    if (row.status !== NEW && decision?.action !== ImportAction.RESTORE) {
      continue;
    }
    const bill = decision
      ? free.get(linkedBill(decision) ?? '')
      : sureBill(matches, row);
    const main = decision?.main ?? LinkMain.BILL;
    if (bill) plan.links.push({ row, bill, index, main });
    if (!bill || main === LinkMain.BANK) {
      plan.expenses.push({
        row,
        expense: toExpense(row, index, decision),
        ...refusedBill(decision, refusable),
        ...(bill && { replacedBillId: bill.id }),
      });
    }
  }
  return plan;
}

function refusedBill(
  decision: ImportDecisionDto | undefined,
  refusable: Map<string, boolean>,
): Pick<PlannedExpense, 'refusedBillId'> {
  const id = decision?.refused_bill_id;
  return id != null && refusable.get(id) === true ? { refusedBillId: id } : {};
}

function linkedBill({
  action,
  bill_id,
}: ImportDecisionDto): string | undefined {
  return action === ImportAction.LINK ? bill_id : undefined;
}

function sureBill(
  matches: Map<string, BankMatch>,
  { id }: BankTransaction,
): CandidateBill | undefined {
  const match = matches.get(id);
  return match?.level === 'strong' ? match.bill : undefined;
}

/** The first decision of each row, by its id, and the bills they link. */
function checkDecisions({
  rows,
  before,
  spent,
  decisions,
  bills,
  refusable,
}: Statement): {
  decided: Map<string, CheckedDecision>;
  free: Map<string, CandidateBill>;
  taken: Set<string>;
  errors: ManualBatchRowErrorDto[];
} {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const free = new Map(bills.map((bill) => [bill.id, bill]));
  const taken = new Set<string>();
  const errors: ManualBatchRowErrorDto[] = [];
  const decided = new Map<string, CheckedDecision>();
  for (const [index, decision] of decisions.entries()) {
    const id = decision.transaction_id;
    const row = byId.get(id);
    const problems =
      !row || decided.has(id)
        ? [
            {
              field: 'transaction_id',
              message: row
                ? 'The row has a decision already'
                : 'Not a row of this import',
            },
          ]
        : problemsOf({
            row,
            decision,
            before: before.get(id),
            spent: spent.has(id),
            bills: { free, taken },
            refusable,
          });
    errors.push(...problems.map((problem) => ({ index, ...problem })));
    if (!row || decided.has(id)) continue;
    decided.set(id, { index, decision, valid: problems.length === 0 });
    const billId = linkedBill(decision);
    // A row found again leaves its bill to the others.
    if (billId != null && row.status === NEW) taken.add(billId);
  }
  return { decided, free, taken, errors };
}

function refusedTexts(
  rows: BankTransaction[],
  decisions: ImportDecisionDto[],
): string[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return decisions.flatMap(({ transaction_id, no_category }) => {
    const row = byId.get(transaction_id);
    return no_category === true && row && hasShop(row)
      ? [row.raw_merchant]
      : [];
  });
}

/** The expense a purchase becomes; without a decision its shop decides. */
export function toExpense(
  row: BankTransaction,
  index: number | null,
  decision?: ImportDecisionDto,
): BankExpense {
  return {
    index,
    bill_date: row.operation_date,
    ...billedSum(row),
    merchant: hasShop(row) ? row.raw_merchant : null,
    category_id: decision?.category_id ?? undefined,
    sub_category_id: decision?.sub_category_id ?? undefined,
    group_id: decision?.group_id ?? undefined,
    name: decision?.name ?? undefined,
    split: decision?.split ?? undefined,
    remember_category: decision?.remember_category ?? true,
    no_category: decision?.no_category === true || undefined,
    suggested: hasShop(row) ? suggestionOf(row) : undefined,
  };
}
