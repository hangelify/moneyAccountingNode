import { extname, join } from 'node:path';
import { Injectable } from '@nestjs/common';
import {
  runInProcess,
  ProcessLimitError,
  type ProcessLimits,
} from '../../../common/utils/limited-process';
import { BankImportErrorCode } from '../../../types/bank-import-error.enum';
import type { ParsedStatement } from './parsed-statement';
import { StatementReadError } from './read-statement';
import type { StatementReply } from './statement.child';

/** `.js` in dist, `.ts` under jest. */
const SCRIPT = join(__dirname, `statement.child${extname(__filename)}`);

/** Half a year of maib takes 0.6 s and 130 MB. */
const LIMITS: ProcessLimits = {
  timeoutMs: 10_000,
  heapMb: 256,
  memoryMb: 600,
};

/** Reads uploaded statements in a process a crafted file cannot outgrow. */
@Injectable()
export class StatementParser {
  /**
   * Throws StatementReadError when the file is to blame, another Error when we
   * are.
   */
  async parse(file: Uint8Array): Promise<ParsedStatement> {
    const reply = await run(file);
    if (reply.ok) return reply.statement;
    throw new StatementReadError(reply.code, reply.message, reply.bank);
  }
}

async function run(file: Uint8Array): Promise<StatementReply> {
  try {
    return await runInProcess<StatementReply>(SCRIPT, file, LIMITS);
  } catch (err) {
    if (!(err instanceof ProcessLimitError)) throw err;
    throw new StatementReadError(
      BankImportErrorCode.UNSUPPORTED_FILE,
      'The file takes too much time or memory to read',
      null,
      { cause: err },
    );
  }
}
