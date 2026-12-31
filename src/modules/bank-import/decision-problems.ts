import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import type { CandidateBill } from '../bill';
import {
  ImportAction,
  type ImportDecisionDto,
  LinkMain,
} from './dto/confirm-bank-import.dto';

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
  refusable: Map<string, boolean>;
}

interface LinkableBills {
  free: Map<string, CandidateBill>;
  /** Those that the decisions before this one link. */
  taken: Set<string>;
}

const CATEGORY_FIELDS = ['category_id', 'sub_category_id'] as const;
const TARGET_FIELDS = [...CATEGORY_FIELDS, 'group_id'] as const;
const { NEW, SKIPPED, ALREADY_IMPORTED } = BankTransactionStatus;

/**
 * What is wrong with a decision (HAN-81). The messages leave the bank's text
 * out: it may name a person.
 */
export function problemsOf(decided: Decided): Problem[] {
  const { action, bill_id, main, refused_bill_id } = decided.decision;
  return [
    ...actionProblems(decided),
    ...(action === ImportAction.LINK
      ? []
      : Object.entries({ bill_id, main })
          .filter(([, value]) => value != null)
          .map(([field]) => ({
            field,
            message: `Send ${field} only with link`,
          }))),
    ...(refused_bill_id != null
      ? refusalProblems(action, decided.refusable.has(refused_bill_id))
      : []),
  ];
}

function refusalProblems(action: ImportAction, found: boolean): Problem[] {
  const refuse = (message: string): Problem[] => [
    { field: 'refused_bill_id', message },
  ];
  if (action !== ImportAction.CREATE) {
    return refuse('Send refused_bill_id only with create');
  }
  return found ? [] : refuse('Bill not found');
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
      return [
        ...linkProblems(decided),
        ...(decided.decision.main === LinkMain.BANK
          ? [...targetProblems(decided.decision), ...nameProblems(decided)]
          : billFieldProblems(decided.decision)),
      ];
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

/** Whether it is a purchase: only its text names a shop. */
export function hasShop({ type }: BankTransaction): boolean {
  return type === BankTransactionType.EXPENSE;
}
