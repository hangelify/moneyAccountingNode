/** What became of a statement row. */
export enum BankTransactionStatus {
  NEW = 'new',
  /** A bill was created from it. */
  CREATED = 'created',
  /** Attached to a bill that existed before. */
  LINKED = 'linked',
  /** The same transaction came with an earlier import. */
  ALREADY_IMPORTED = 'already_imported',
  /** Not spending: income, a transfer, a withdrawal, a refund. */
  SKIPPED = 'skipped',
  SKIPPED_BY_USER = 'skipped_by_user',
}
