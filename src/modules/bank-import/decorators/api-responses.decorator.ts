import { applyDecorators } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import {
  BankImportPreviewDto,
  ImportNotPendingDto,
} from '../dto/bank-import-preview.dto';
import {
  BankImportDetailDto,
  BankImportDto,
  ImportNotCancellableDto,
} from '../dto/bank-import-response.dto';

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
