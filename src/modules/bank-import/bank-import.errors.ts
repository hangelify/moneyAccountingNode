import { ConflictException, NotFoundException } from '@nestjs/common';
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
