/** Where a name of a market was first seen (HAN-74). */
export enum MarketNameSource {
  /** Confirmed on a bill read from a receipt photo. */
  RECEIPT = 'receipt',
  /** Typed in by hand. */
  MANUAL = 'manual',
  /** Printed in a bank statement. */
  BANK = 'bank',
  /** The name of a market that had none, added by `markets:names`. */
  BACKFILL = 'backfill',
}
