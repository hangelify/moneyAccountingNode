export type StatementTotal = 'out' | 'in' | 'fee';

/** What the user has to know before trusting the operations of a statement. */
export type StatementWarning =
  /**
   * A line left out of the operations. The text may name a person, so it is
   * erased when the import is cancelled, copied or confirmed long ago.
   */
  | { kind: 'unread_row'; page: number; text?: string }
  /** The operations do not add up to the total the bank printed. */
  | {
      kind: 'total_mismatch';
      total: StatementTotal;
      expected: string;
      actual: string;
    }
  | { kind: 'total_missing'; total: StatementTotal };
