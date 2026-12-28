import { createHash } from 'node:crypto';
import {
  HttpException,
  HttpStatus,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import { HttpExceptionWithHeaders } from '../../common/exceptions/http-exception-with-headers';
import { BankImportErrorCode } from '../../types/bank-import-error.enum';
import { BankStatementFormat } from '../../types/bank-statement-format.enum';
import { BankImportPreviewService } from './bank-import-preview.service';
import { BankImportService } from './bank-import.service';
import type { BankImportPreviewDto } from './dto/bank-import-preview.dto';
import { StatementSaver } from './statement-saver.service';
import { StatementReadError } from './statement/read-statement';
import { StatementParser } from './statement/statement-parser';

const RETRY_AFTER_SEC = 5;

interface Upload {
  householdId: string;
  userId: string;
  file: Buffer;
}

/**
 * Turns an uploaded file into a pending import and its preview, within one
 * request (HAN-78). The file is not stored. The bank's text may name people,
 * so it never gets into a log or an error.
 */
@Injectable()
export class BankImportUploadService {
  private readonly log = new Logger(BankImportUploadService.name);
  /** Whether a file is being read: each takes a process and up to 600 MB. */
  private busy = false;

  constructor(
    private readonly parser: StatementParser,
    private readonly imports: BankImportService,
    private readonly previews: BankImportPreviewService,
    private readonly saver: StatementSaver,
  ) {}

  /**
   * The preview of the new import. Whatever goes wrong, the import does not
   * stay `processing`: it is failed, or cancelled by the user meanwhile.
   */
  async upload(args: Upload): Promise<BankImportPreviewDto> {
    if (this.busy) {
      throw new HttpExceptionWithHeaders(
        {
          statusCode: HttpStatus.SERVICE_UNAVAILABLE,
          message: 'Another statement is being read, try again in a moment',
          reason: 'busy',
        },
        HttpStatus.SERVICE_UNAVAILABLE,
        { 'Retry-After': String(RETRY_AFTER_SEC) },
      );
    }
    this.busy = true;
    try {
      const { id } = await this.imports.create({
        householdId: args.householdId,
        userId: args.userId,
        format: BankStatementFormat.PDF,
        fileSha256: createHash('sha256').update(args.file).digest('hex'),
      });
      await this.read(id, args);
      // A 409 when the user cancelled the import while it was being read.
      return await this.previews.get(args.householdId, id);
    } finally {
      this.busy = false;
    }
  }

  private async read(
    importId: string,
    { householdId, file }: Upload,
  ): Promise<void> {
    try {
      const statement = await this.parser.parse(file);
      await this.saver.save(householdId, importId, statement);
    } catch (err) {
      // The saver's transaction has rolled back by now: before that,
      // markFailed would wait for its lock forever.
      throw await this.fail(importId, err);
    }
  }

  /** Marks the import as failed; returns what the request ends with. */
  private async fail(importId: string, err: unknown): Promise<HttpException> {
    const blamed = err instanceof StatementReadError ? err : null;
    if (!blamed) this.logError(importId, 'was not read', err);
    try {
      await this.imports.markFailed(
        importId,
        blamed?.code ?? BankImportErrorCode.INTERNAL_ERROR,
        blamed?.bank ?? null,
      );
    } catch (markErr) {
      this.logError(importId, 'could not be marked as failed', markErr);
      return internalError();
    }
    if (!blamed) return internalError();
    return new UnprocessableEntityException({
      statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
      message: blamed.message,
      reason: blamed.code,
      import_id: importId,
    });
  }

  /** Not the message: the one of the database may quote the row. */
  private logError(importId: string, what: string, err: unknown): void {
    const { name, code } = err as { name?: unknown; code?: unknown };
    this.log.error(
      `Bank import ${importId} ${what}: ${String(name)}, code ${String(code)}`,
    );
  }
}

/** Without a cause, which would bring the message of the database along. */
function internalError(): InternalServerErrorException {
  return new InternalServerErrorException('The statement could not be saved');
}
