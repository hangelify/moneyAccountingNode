import { extractPdfText, PdfReadError } from '../../../common/utils/pdf-text';
import type { PdfText, PdfTextLimits } from '../../../common/utils/pdf-text';
import { BankCode } from '../../../types/bank-code.enum';
import { BankImportErrorCode } from '../../../types/bank-import-error.enum';
import { isMaibStatement, parseMaibStatement } from './maib-statement';
import type { ParsedStatement } from './parsed-statement';

/** Half a year of maib is 0.1 MB, 12 pages, 3 300 items, 28 000 characters. */
export const MAX_STATEMENT_BYTES = 5 * 1024 * 1024;
const TEXT_LIMITS: PdfTextLimits = {
  pages: 150,
  items: 100_000,
  characters: 500_000,
};

/** Why a file gave no statement; the message never quotes the file. */
export class StatementReadError extends Error {
  override readonly name = 'StatementReadError';

  constructor(
    readonly code:
      | BankImportErrorCode.UNSUPPORTED_FILE
      | BankImportErrorCode.PARSE_FAILED,
    message: string,
    /** Null when the bank was not recognized. */
    readonly bank: BankCode | null,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

interface StatementReader {
  bank: BankCode;
  matches: (text: PdfText) => boolean;
  /** Null when the statement has nothing that can be read. */
  parse: (text: PdfText) => ParsedStatement | null;
}

/** One per bank; the first that matches reads the file. */
const PDF_READERS: StatementReader[] = [
  {
    bank: BankCode.MAIB,
    matches: isMaibStatement,
    parse: parseMaibStatement,
  },
];

/**
 * Recognizes the bank by the content of the file and reads its operations.
 * Look at the warnings: rows that were not read are only there. Throws
 * StatementReadError when the file gives nothing at all.
 *
 * Its limits are checked page by page, so one crafted page can block the
 * process: read an uploaded file through StatementParser.
 */
export async function readStatement(
  file: Uint8Array,
): Promise<ParsedStatement> {
  if (file.length > MAX_STATEMENT_BYTES) {
    throw unsupported('The file is too large');
  }
  const text = await readText(file);
  const reader = PDF_READERS.find(({ matches }) => matches(text));
  if (!reader) throw unsupported('Not a statement of a known bank');
  const statement = reader.parse(text);
  if (!statement) {
    throw new StatementReadError(
      BankImportErrorCode.PARSE_FAILED,
      'No operations could be read from the statement',
      reader.bank,
    );
  }
  return statement;
}

async function readText(file: Uint8Array): Promise<PdfText> {
  try {
    return await extractPdfText(file, TEXT_LIMITS);
  } catch (err) {
    if (!(err instanceof PdfReadError)) throw err;
    throw unsupported(err.message, { cause: err });
  }
}

function unsupported(
  message: string,
  options?: ErrorOptions,
): StatementReadError {
  return new StatementReadError(
    BankImportErrorCode.UNSUPPORTED_FILE,
    message,
    null,
    options,
  );
}
