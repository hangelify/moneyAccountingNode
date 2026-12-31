import {
  ConflictException,
  InternalServerErrorException,
  type Logger,
  NotFoundException,
} from '@nestjs/common';
import type { BankImportStatus } from '../../types/bank-import-status.enum';

export function importNotFound(importId: string): NotFoundException {
  return new NotFoundException(`Bank import with ID ${importId} not found`);
}

/** The 409 of an import that is not pending; `message` says what was refused. */
export function importNotPending(
  status: BankImportStatus,
  message: string,
): ConflictException {
  return new ConflictException({
    statusCode: 409,
    message,
    reason: 'not_pending',
    status,
  });
}

/** Class and code of an error: its message may quote the bank's text. */
export function errorLabel(err: unknown): string {
  const { name, code } = err as { name?: unknown; code?: unknown };
  return `${String(name)}, code ${String(code)}`;
}

/**
 * Logs an unexpected error by its label only and returns the 500 to throw:
 * without a cause, which would bring the message of the database along.
 */
export function hiddenError(
  log: Logger,
  err: unknown,
  { logged, answered }: { logged: string; answered: string },
): InternalServerErrorException {
  log.error(`${logged}: ${errorLabel(err)}`);
  return new InternalServerErrorException(answered);
}
