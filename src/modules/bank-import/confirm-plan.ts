import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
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
} from './dto/confirm-bank-import.dto';
import { suggestionOf } from './shop-categories';

/** A purchase that is a bill of the household already. */
export interface PlannedLink {
  row: BankTransaction;
  billId: string;
  /** Of the decision; null for a link by default. */
  index: number | null;
}

export interface ConfirmPlan {
  /** In the order of the statement, as links. */
  expenses: { row: BankTransaction; expense: BankExpense }[];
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
}

interface Problem {
  field: string;
  message: string;
}

/** A decision with what its checks need to know of its row. */
interface Decided {
  row: BankTransaction;
  decision: ImportDecisionDto;
  /** The row's status before the second search for duplicates. */
  before: BankTransactionStatus | undefined;
  /** Whether the operation is a bill already. */
  spent: boolean;
  bills: LinkableBills;
}

interface LinkableBills {
  free: Set<string>;
  /** Those that the decisions before this one link. */
  taken: Set<string>;
}

interface CheckedDecision {
  index: number;
  decision: ImportDecisionDto;
  valid: boolean;
}

const CATEGORY_FIELDS = ['category_id', 'sub_category_id'] as const;
const TARGET_FIELDS = [...CATEGORY_FIELDS, 'group_id'] as const;
const { NEW, SKIPPED, ALREADY_IMPORTED } = BankTransactionStatus;

/**
 * What each row of a statement becomes (HAN-81). A purchase without a
 * decision is linked to the bill it surely is, unless a decision links that
 * bill (HAN-288). The messages leave the bank's text out: it may name a
 * person.
 */
export function planConfirm(statement: Statement): ConfirmPlan {
  const { rows, decisions, charges, bills } = statement;
  const { decided, taken, errors } = checkDecisions(statement);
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
    } else if (decision?.action === ImportAction.RESTORE) {
      plan.expenses.push({ row, expense: toExpense(row, index, decision) });
    } else if (row.status === NEW) {
      // One found again is left to the statement it came with.
      const billId = decision ? linkedBill(decision) : sureBill(matches, row);
      if (billId === undefined) {
        plan.expenses.push({ row, expense: toExpense(row, index, decision) });
      } else {
        plan.links.push({ row, billId, index });
      }
    }
  }
  return plan;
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
): string | undefined {
  const match = matches.get(id);
  return match?.level === 'strong' ? match.bill.id : undefined;
}

/** The first decision of each row, by its id, and the bills they link. */
function checkDecisions({ rows, before, spent, decisions, bills }: Statement): {
  decided: Map<string, CheckedDecision>;
  taken: Set<string>;
  errors: ManualBatchRowErrorDto[];
} {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const free = new Set(bills.map(({ id }) => id));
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
          });
    errors.push(...problems.map((problem) => ({ index, ...problem })));
    if (!row || decided.has(id)) continue;
    decided.set(id, { index, decision, valid: problems.length === 0 });
    const billId = linkedBill(decision);
    // A row found again leaves its bill to the others.
    if (billId != null && row.status === NEW) taken.add(billId);
  }
  return { decided, taken, errors };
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

function problemsOf(decided: Decided): Problem[] {
  const { action, bill_id } = decided.decision;
  return [
    ...actionProblems(decided),
    ...(action !== ImportAction.LINK && bill_id != null
      ? [{ field: 'bill_id', message: 'Send bill_id only with link' }]
      : []),
  ];
}

function actionProblems(decided: Decided): Problem[] {
  switch (decided.decision.action) {
    case ImportAction.CREATE:
      return [
        ...(decided.before === NEW
          ? []
          : [{ field: 'action', message: 'Only a new row can be created' }]),
        ...targetProblems(decided.decision),
        ...nameProblems(decided),
      ];
    case ImportAction.SKIP:
      return billFieldProblems(decided.decision);
    case ImportAction.RESTORE:
      return [
        ...restoreProblems(decided),
        ...targetProblems(decided.decision),
        ...nameProblems(decided),
      ];
    case ImportAction.LINK:
      return [...linkProblems(decided), ...billFieldProblems(decided.decision)];
  }
}

/** What is said about a new bill, where there is none. */
function billFieldProblems(decision: ImportDecisionDto): Problem[] {
  const fields = [...TARGET_FIELDS, 'split', 'name'] as const;
  return [
    ...fields.filter((field) => decision[field] != null),
    ...(decision.no_category === true ? ['no_category'] : []),
  ].map((field) => ({
    field,
    message: `Send no ${field} with ${decision.action}`,
  }));
}

function linkProblems({ row, decision, before, bills }: Decided): Problem[] {
  if (before !== NEW || !hasShop(row)) {
    return [{ field: 'action', message: 'Only a new purchase can be linked' }];
  }
  const refuse = (message: string): Problem[] => [
    { field: 'bill_id', message },
  ];
  const { bill_id } = decision;
  if (bill_id == null) return refuse('Send the bill to link');
  // The link of a row found again does nothing.
  if (row.status !== NEW) return [];
  if (bills.taken.has(bill_id)) {
    return refuse('Another row is linked to the bill');
  }
  return bills.free.has(bill_id)
    ? []
    : refuse('Not a confirmed bill without a bank operation');
}

function restoreProblems({ row, before, spent }: Decided): Problem[] {
  const refuse = (message: string): Problem[] => [{ field: 'action', message }];
  if (before !== SKIPPED && before !== ALREADY_IMPORTED) {
    return refuse('Only a skipped or already imported row can be restored');
  }
  if (!row.amount.startsWith('-')) {
    return refuse('Received money cannot become an expense');
  }
  return spent ? refuse('The operation is an expense already') : [];
}

function targetProblems(decision: ImportDecisionDto): Problem[] {
  const conflicts = (
    fields: readonly ((typeof TARGET_FIELDS)[number] | 'split')[],
    other: string,
  ): Problem[] =>
    fields
      .filter((field) => decision[field] != null)
      .map((field) => ({
        field,
        message: `Send ${other} or ${field}, not both`,
      }));
  return [
    ...(decision.split == null ? [] : conflicts(TARGET_FIELDS, 'split')),
    ...(decision.no_category === true
      ? conflicts([...CATEGORY_FIELDS, 'split'], 'no_category')
      : []),
  ];
}

/** A name is for a restored row without a shop, and such a row needs one. */
function nameProblems({ row, decision, before }: Decided): Problem[] {
  const nameable =
    decision.action === ImportAction.RESTORE && before !== NEW && !hasShop(row);
  if (decision.name != null) {
    return nameable
      ? []
      : [{ field: 'name', message: 'Only a restored transfer takes a name' }];
  }
  const named =
    decision.split != null || TARGET_FIELDS.some((f) => decision[f] != null);
  return nameable && row.amount.startsWith('-') && !named
    ? [{ field: 'name', message: 'Send a name, a category or a group' }]
    : [];
}

function hasShop({ type }: BankTransaction): boolean {
  return type === BankTransactionType.EXPENSE;
}

function toExpense(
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
