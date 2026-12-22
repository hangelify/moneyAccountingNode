/** What became of the bill of a batch item. */
export enum BatchItemBillStatus {
  DRAFT = 'draft',
  CONFIRMED = 'confirmed',
  /** Confirmed as a copy of another bill. */
  DUPLICATE = 'duplicate',
  FAILED = 'failed',
  /** Deleted, by a member or by the stale draft cleanup. */
  DISCARDED = 'discarded',
}
