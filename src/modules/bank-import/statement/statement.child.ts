import { answerParent } from '../../../common/utils/limited-process-child';
import type { BankCode } from '../../../types/bank-code.enum';
import type { ParsedStatement } from './parsed-statement';
import { readStatement, StatementReadError } from './read-statement';

// Started by StatementParser, which sends it the bytes of a file.

/** An error class does not survive the way between processes. */
export type StatementReply =
  | { ok: true; statement: ParsedStatement }
  | {
      ok: false;
      code: StatementReadError['code'];
      bank: BankCode | null;
      message: string;
    };

async function reply(file: Uint8Array): Promise<StatementReply> {
  try {
    return { ok: true, statement: await readStatement(file) };
  } catch (err) {
    // Anything else is our fault: it ends the process with an error.
    if (!(err instanceof StatementReadError)) throw err;
    const { code, bank, message } = err;
    return { ok: false, code, bank, message };
  }
}

answerParent((file) => reply(file as Uint8Array));
