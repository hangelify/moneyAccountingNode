import { applyDecorators } from '@nestjs/common';
import { ApiExtraModels, ApiResponse, getSchemaPath } from '@nestjs/swagger';
import {
  AiErrorResponseDto,
  BillDetailResponseDto,
  ManualBatchErrorResponseDto,
  ValidationErrorResponseDto,
} from '../../bill';
import {
  BankImportPreviewDto,
  ImportNotPendingDto,
} from '../dto/bank-import-preview.dto';
import {
  BankImportDetailDto,
  BankImportDto,
  ImportNotCancellableDto,
} from '../dto/bank-import-response.dto';
import {
  FileAlreadyImportedDto,
  StatementNotReadDto,
  UploadBusyDto,
} from '../dto/bank-import-upload-errors.dto';

type Decorator = MethodDecorator & ClassDecorator;

const accessErrors = (): Decorator =>
  applyDecorators(
    ApiResponse({ status: 401, description: 'Unauthorized' }),
    ApiResponse({ status: 403, description: 'Not a member of the household' }),
  );

const importErrors = (): Decorator =>
  applyDecorators(
    ApiResponse({ status: 400, description: 'Malformed import id' }),
    accessErrors(),
    ApiResponse({ status: 404, description: 'Bank import not found' }),
  );

export const ApiListBankImportsResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description: 'Newest first, without cancelled imports',
      type: [BankImportDto],
    }),
    accessErrors(),
  );

export const ApiUploadStatementResponses = (): Decorator =>
  applyDecorators(
    ApiExtraModels(FileAlreadyImportedDto, ImportNotPendingDto),
    ApiResponse({
      status: 201,
      description: 'The new import, pending, with its preview',
      type: BankImportPreviewDto,
    }),
    ApiResponse({
      status: 400,
      description: 'Not exactly one file in the field "file"',
    }),
    accessErrors(),
    ApiResponse({
      status: 409,
      description:
        'file_already_imported: another import has this file; not_pending: the import was cancelled while the file was being read',
      schema: {
        oneOf: [
          { $ref: getSchemaPath(FileAlreadyImportedDto) },
          { $ref: getSchemaPath(ImportNotPendingDto) },
        ],
      },
    }),
    ApiResponse({ status: 413, description: 'The file is over 5 MB' }),
    ApiResponse({
      status: 422,
      description: 'The file was not read; the import is saved as failed',
      type: StatementNotReadDto,
    }),
    ApiResponse({ status: 429, description: 'Over 10 uploads a minute' }),
    ApiResponse({
      status: 500,
      description: 'Our error; the import is saved as failed (internal_error)',
    }),
    ApiResponse({
      status: 503,
      description: 'Another statement is being read; see Retry-After',
      type: UploadBusyDto,
    }),
  );

export const ApiGetBankImportResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description: 'The import with its rows',
      type: BankImportDetailDto,
    }),
    importErrors(),
  );

export const ApiGetBankImportPreviewResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description: 'The rows in groups, with sums and warnings',
      type: BankImportPreviewDto,
    }),
    importErrors(),
    ApiResponse({
      status: 409,
      description: 'The import is not pending',
      type: ImportNotPendingDto,
    }),
  );

/** Every error of this endpoint has the AiErrorResponseDto body. */
export const ApiCategorizeBankImportResponses = (): Decorator => {
  const errors: [status: number, description: string][] = [
    [400, 'Malformed import id'],
    [401, 'Unauthorized'],
    [403, 'Not a member of the household'],
    [404, 'Bank import not found'],
    [422, 'Every AI provider refused the request'],
    [
      429,
      'Per-user AI limit (per minute / per 24 h, shared with parse-photo; see Retry-After) or daily AI budget exceeded',
    ],
    [500, 'Our error; nothing is written'],
    [502, 'The AI providers failed or gave an unusable answer'],
    [
      503,
      'AI is busy or unavailable, see Retry-After; or not configured, without Retry-After',
    ],
  ];
  return applyDecorators(
    ApiExtraModels(AiErrorResponseDto, ImportNotPendingDto),
    ApiResponse({
      status: 200,
      description: 'The preview with the suggested categories',
      type: BankImportPreviewDto,
    }),
    ...errors.map(([status, description]) =>
      ApiResponse({ status, description, type: AiErrorResponseDto }),
    ),
    ApiResponse({
      status: 409,
      description:
        'The import is not pending, or was confirmed or cancelled while the AI was thinking',
      schema: {
        allOf: [
          { $ref: getSchemaPath(AiErrorResponseDto) },
          { $ref: getSchemaPath(ImportNotPendingDto) },
        ],
      },
    }),
  );
};

export const ApiConfirmBankImportResponses = (): Decorator =>
  applyDecorators(
    ApiExtraModels(ManualBatchErrorResponseDto, ValidationErrorResponseDto),
    ApiResponse({
      status: 200,
      description: 'Confirmed, now or before, with its rows by status',
      type: BankImportDto,
    }),
    importErrors(),
    // After importErrors: of two answers with one status the last one stays.
    ApiResponse({
      status: 400,
      description:
        'Malformed fields (message is a list), or decisions or shops that cannot be applied: errors names each decision by index (its place in decisions) and field, for a part split.1.category_id, for a bill that cannot be linked bill_id, then each entry of shops by its index there and the field shops.transaction_id or shops.market_id',
      schema: {
        oneOf: [
          { $ref: getSchemaPath(ManualBatchErrorResponseDto) },
          { $ref: getSchemaPath(ValidationErrorResponseDto) },
        ],
      },
    }),
    ApiResponse({
      status: 409,
      description: 'The import is cancelled, failed or still being read',
      type: ImportNotPendingDto,
    }),
    ApiResponse({ status: 413, description: 'The body is over 1 MB' }),
    ApiResponse({
      status: 500,
      description: 'Our error; nothing is written',
    }),
  );

export const ApiUnlinkBankTransactionResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description: 'The bill, without that operation',
      type: BillDetailResponseDto,
    }),
    ApiResponse({
      status: 400,
      description:
        'Malformed bill id, or the bill has no linked operation: it never had one, it was unlinked before, or it is a bank expense marked as a duplicate',
    }),
    accessErrors(),
    ApiResponse({
      status: 404,
      description: 'No such bill in this household, or it is deleted',
    }),
    ApiResponse({ status: 500, description: 'Our error; nothing is written' }),
  );

export const ApiCancelBankImportResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 204,
      description: 'Cancelled, now or before; its rows are deleted',
    }),
    importErrors(),
    ApiResponse({
      status: 409,
      description: 'The import is confirmed or failed',
      type: ImportNotCancellableDto,
    }),
  );
