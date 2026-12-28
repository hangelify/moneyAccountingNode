import { ApiProperty } from '@nestjs/swagger';
import { BankImportErrorCode } from '../../../types/bank-import-error.enum';
import { BankImportStatus } from '../../../types/bank-import-status.enum';

export class FileAlreadyImportedDto {
  @ApiProperty({ example: 409 })
  statusCode!: number;

  @ApiProperty({ example: 'This file has already been imported' })
  message!: string;

  @ApiProperty({ enum: ['file_already_imported'] })
  reason!: 'file_already_imported';

  @ApiProperty({ format: 'uuid', description: 'The import of this file' })
  import_id!: string;

  @ApiProperty({
    enum: [
      BankImportStatus.PROCESSING,
      BankImportStatus.PENDING,
      BankImportStatus.CONFIRMED,
    ],
    description: 'The status of that import',
  })
  status!: BankImportStatus;
}

export class StatementNotReadDto {
  @ApiProperty({ example: 422 })
  statusCode!: number;

  @ApiProperty({ example: 'Not a statement of a known bank' })
  message!: string;

  @ApiProperty({
    enum: [
      BankImportErrorCode.UNSUPPORTED_FILE,
      BankImportErrorCode.PARSE_FAILED,
    ],
    description:
      'unsupported_file: not a PDF, not a statement of a known bank, or too heavy to read; parse_failed: the bank is known, but no operation could be read',
  })
  reason!: BankImportErrorCode;

  @ApiProperty({
    format: 'uuid',
    description: 'The failed import, which stays in the list',
  })
  import_id!: string;
}

export class UploadBusyDto {
  @ApiProperty({ example: 503 })
  statusCode!: number;

  @ApiProperty({
    example: 'Another statement is being read, try again in a moment',
  })
  message!: string;

  @ApiProperty({ enum: ['busy'] })
  reason!: 'busy';
}
