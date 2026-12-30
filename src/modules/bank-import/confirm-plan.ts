import type { BankTransaction } from '../../entities/bank-transaction.entity';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';
import type { BankExpense, ManualBatchRowErrorDto } from '../bill';
import {
  ImportAction,
  type ImportDecisionDto,
} from './dto/confirm-bank-import.dto';
import { suggestionOf } from './shop-categories';

export interface ConfirmPlan {
  /** In the order of the statement. */
  expenses: { row: BankTransaction; expense: BankExpense }[];
  skipped: BankTransaction[];
  /** The bank's texts of the purchases whose category the user refused, those that become no bill too. */
  refused: string[];
  errors: ManualBatchRowErrorDto[];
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
}

const CATEGORY_FIELDS = ['category_id', 'sub_category_id'] as const;
const TARGET_FIELDS = [...CATEGORY_FIELDS, 'group_id'] as const;
const { NEW, SKIPPED, ALREADY_IMPORTED } = BankTransactionStatus;

/**
 * What each row of a statement becomes (HAN-81). `rows` are the import's,
 * after the second search for duplicates; `before` is each row's status ahead
 * of it, by id. `spent` holds the ids of rows whose operation is a bill
 * already. The messages leave the bank's text out: it may name a person.
 */
export function planConfirm(
  rows: BankTransaction[],
  before: Map<string, BankTransactionStatus>,
  spent: Set<string>,
  decisions: ImportDecisionDto[],
): ConfirmPlan {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const errors: ManualBatchRowErrorDto[] = [];
  const decided = new Map<
    string,
    { index: number; decision: ImportDecisionDto; valid: boolean }
  >();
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
          });
    errors.push(...problems.map((problem) => ({ index, ...problem })));
    if (!decided.has(id)) {
      decided.set(id, { index, decision, valid: problems.length === 0 });
    }
  }

  const expenses: ConfirmPlan['expenses'] = [];
  const skipped: BankTransaction[] = [];
  for (const row of rows.toSorted((a, b) => a.row_index - b.row_index)) {
    const { index = null, decision, valid = true } = decided.get(row.id) ?? {};
    if (!valid) continue;
    if (decision?.action === ImportAction.SKIP) {
      skipped.push(row);
    } else if (
      // One found again is left to the statement it came with.
      row.status === NEW ||
      decision?.action === ImportAction.RESTORE
    ) {
      expenses.push({ row, expense: toExpense(row, index, decision) });
    }
  }
  return { expenses, skipped, refused: refusedTexts(byId, decisions), errors };
}

function refusedTexts(
  rows: Map<string, BankTransaction>,
  decisions: ImportDecisionDto[],
): string[] {
  return decisions.flatMap(({ transaction_id, no_category }) => {
    const row = rows.get(transaction_id);
    return no_category === true && row && hasShop(row)
      ? [row.raw_merchant]
      : [];
  });
}

function problemsOf(decided: Decided): Problem[] {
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
      return [
        ...[...TARGET_FIELDS, 'split' as const, 'name' as const].filter(
          (field) => decided.decision[field] != null,
        ),
        ...(decided.decision.no_category === true ? ['no_category'] : []),
      ].map((field) => ({ field, message: `Send no ${field} with skip` }));
    case ImportAction.RESTORE:
      return [
        ...restoreProblems(decided),
        ...targetProblems(decided.decision),
        ...nameProblems(decided),
      ];
  }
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
  // In the account's own currency the debited amount counts: the original one
  // leaves the bank's fee out.
  const [amount, currency] =
    row.original_amount != null &&
    row.original_currency != null &&
    row.original_currency !== row.currency
      ? [row.original_amount, row.original_currency]
      : [row.amount, row.currency];
  return {
    index,
    bill_date: row.operation_date,
    amount: Math.abs(Number(amount)),
    currency,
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
