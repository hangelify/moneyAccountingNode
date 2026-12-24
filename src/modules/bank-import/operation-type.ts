import { BankCode } from '../../types/bank-code.enum';
import { BankTransactionStatus } from '../../types/bank-transaction-status.enum';
import { BankTransactionType } from '../../types/bank-transaction-type.enum';

/** What the type is read from; a BankTransaction fits. */
interface OperationRow {
  /** Signed decimal: negative when the account was charged. */
  amount: string;
  /** The description as printed by the bank. */
  raw_merchant: string;
}

interface OperationRule {
  /** Whole words the description starts with: lower case, no diacritics. */
  starts: string[];
  /** The type of a charge; without one the rule does not apply to charges. */
  debit?: BankTransactionType;
  /** The same for money received. */
  credit?: BankTransactionType;
}

/** The first rule that fits wins. */
const RULES: Record<BankCode, OperationRule[]> = {
  [BankCode.MAIB]: [
    {
      starts: ['a2a de', 'p2p de', 'transfer mia de', 'maib p2p'],
      debit: BankTransactionType.TRANSFER,
      credit: BankTransactionType.TRANSFER,
    },
    { starts: ['atm'], debit: BankTransactionType.CASH_WITHDRAWAL },
    // Not "transfer" alone: "Transfer Retragere Cashback" is income, although
    // "retragere" means withdrawal.
    {
      starts: ['transfer returnarea sumei'],
      credit: BankTransactionType.REFUND,
    },
  ],
};

/**
 * Tells spending from the rest of a statement (HAN-77). A charge no rule
 * knows is an expense: the user sees it and can skip it, while spending
 * taken for something else would go unnoticed.
 */
export function classifyOperation(
  bank: BankCode,
  { amount, raw_merchant }: OperationRow,
): BankTransactionType {
  const side = amount.startsWith('-') ? 'debit' : 'credit';
  const text = fold(raw_merchant);
  const rule = RULES[bank].find(
    (candidate) =>
      candidate[side] !== undefined &&
      candidate.starts.some((start) => `${text} `.startsWith(`${start} `)),
  );
  return (
    rule?.[side] ??
    (side === 'debit'
      ? BankTransactionType.EXPENSE
      : BankTransactionType.INCOME)
  );
}

/** Only spending waits for a bill; the user can bring the rest back. */
export function initialStatus(
  type: BankTransactionType,
): BankTransactionStatus.NEW | BankTransactionStatus.SKIPPED {
  return type === BankTransactionType.EXPENSE
    ? BankTransactionStatus.NEW
    : BankTransactionStatus.SKIPPED;
}

function fold(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}
