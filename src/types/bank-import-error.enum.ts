/** Why a bank statement was not read. */
export enum BankImportErrorCode {
  /** Not a statement of a bank and format the app knows. */
  UNSUPPORTED_FILE = 'unsupported_file',
  /** A known statement whose content could not be read. */
  PARSE_FAILED = 'parse_failed',
  INTERNAL_ERROR = 'internal_error',
}
