import { extname, join } from 'node:path';
import { Injectable } from '@nestjs/common';
import {
  runInWorker,
  WorkerLimitError,
  type WorkerLimits,
} from '../../../common/utils/limited-worker';
import { BankImportErrorCode } from '../../../types/bank-import-error.enum';
import type { ParsedStatement } from './parsed-statement';
import { StatementReadError } from './read-statement';
import type { StatementReply } from './statement.worker';

/** `.js` in dist, `.ts` under jest. */
const WORKER = join(__dirname, `statement.worker${extname(__filename)}`);

/**
 * Half a year of maib takes 0.5 s and 130 MB. `growthMb` is the memory limit;
 * the heap is far above it on purpose, see WorkerLimits.
 */
const LIMITS: WorkerLimits = {
  timeoutMs: 10_000,
  heapMb: 4096,
  growthMb: 600,
};

/** Reads uploaded statements in a thread a crafted file cannot outgrow. */
@Injectable()
export class StatementParser {
  /**
   * One file at a time, as `runInWorker` says. Throws StatementReadError when
   * the file is to blame, another Error when we are.
   */
  async parse(file: Uint8Array): Promise<ParsedStatement> {
    const reply = await this.run(file);
    if (reply.ok) return reply.statement;
    throw new StatementReadError(reply.code, reply.message, reply.bank);
  }

  private async run(file: Uint8Array): Promise<StatementReply> {
    try {
      return await runInWorker<StatementReply>(WORKER, file, LIMITS);
    } catch (err) {
      if (!(err instanceof WorkerLimitError)) throw err;
      throw new StatementReadError(
        BankImportErrorCode.UNSUPPORTED_FILE,
        'The file takes too much time or memory to read',
        null,
        { cause: err },
      );
    }
  }
}
