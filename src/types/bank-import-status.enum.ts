export enum BankImportStatus {
  /** The file is being read. */
  PROCESSING = 'processing',
  /** Read; waits for the user to confirm the preview. */
  PENDING = 'pending',
  CONFIRMED = 'confirmed',
  CANCELLED = 'cancelled',
  /** Not read; the import has an error code. */
  FAILED = 'failed',
}
