import { applyDecorators } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiBadRequestResponse,
  ApiUnauthorizedResponse,
  ApiForbiddenResponse,
  ApiBadGatewayResponse,
  ApiTooManyRequestsResponse,
  ApiServiceUnavailableResponse,
  ApiUnprocessableEntityResponse,
  ApiPayloadTooLargeResponse,
  ApiUnsupportedMediaTypeResponse,
  ApiResponse,
  ApiAcceptedResponse,
  ApiNotFoundResponse,
  ApiConflictResponse,
  ApiProduces,
  ApiExtraModels,
  getSchemaPath,
} from '@nestjs/swagger';
import {
  AiErrorResponseDto,
  ParsePhotoResponseDto,
} from './parsed-bill-response.dto';
import {
  BillDetailResponseDto,
  DraftImageResponseDto,
  DraftListResponseDto,
} from './bill-detail-response.dto';
import { BillDashboardResponseDto } from './bill-dashboard.dto';
import { SpendingBreakdownResponseDto } from './spending-breakdown.dto';
import { BillListResponseDto } from './bill-list-response.dto';
import { BillsByCategoryResponseDto } from './bills-by-category-response.dto';
import { BillsByGroupResponseDto } from './bills-by-group-response.dto';
import { BillsOutsideLimitsResponseDto } from './bills-outside-limits-response.dto';
import { DuplicateSuggestionsResponseDto } from './bill-duplicates.dto';
import { BillBatchResponseDto } from '../batch/dto/bill-batch-response.dto';
import {
  ManualBatchErrorResponseDto,
  ManualBatchResponseDto,
  ValidationErrorResponseDto,
} from './manual-batch-response.dto';
import {
  MoveBillsConflictResponseDto,
  MoveBillsNotFoundResponseDto,
  MoveBillsResponseDto,
} from './move-bills.dto';

export function ApiParsePhotoResponses(): MethodDecorator & ClassDecorator {
  return applyDecorators(
    ApiOkResponse({
      type: ParsePhotoResponseDto,
      description:
        'The recognized bill, saved as a draft; request_id identifies the AI request. ' +
        'If this photo already has an open draft, that draft is returned with duplicate: true and no AI call is made. ' +
        'possible_duplicates lists confirmed bills that may be the same purchase; nothing is blocked.',
    }),
    // Every error of this endpoint has the AiErrorResponseDto body.
    ApiBadRequestResponse({
      type: AiErrorResponseDto,
      description:
        'Missing image, or a multipart body with more than one file or with extra fields.',
    }),
    ApiUnauthorizedResponse({
      type: AiErrorResponseDto,
      description: 'Missing or invalid JWT.',
    }),
    ApiForbiddenResponse({
      type: AiErrorResponseDto,
      description: 'The user is not a member of the household.',
    }),
    ApiPayloadTooLargeResponse({
      type: AiErrorResponseDto,
      description:
        'The file exceeds 10 MB, or the image has more than 100 megapixels.',
    }),
    ApiUnsupportedMediaTypeResponse({
      type: AiErrorResponseDto,
      description:
        'The file content is not a JPEG, PNG or WebP image (HEIC included); the client-sent Content-Type is ignored.',
    }),
    ApiUnprocessableEntityResponse({
      type: AiErrorResponseDto,
      description:
        'One of: the image could not be decoded (request_id: null); every AI provider rejected the image — retake the photo; ' +
        'the photo is not a receipt or no items were recognized on it (no draft is saved); ' +
        'or the bill was recognized but saving the draft failed — the body then also has `parsed`, shaped like the 200 response ' +
        'with an empty draft_id, so the bill can be created manually.',
    }),
    ApiTooManyRequestsResponse({
      type: AiErrorResponseDto,
      description:
        'Per-user AI limit (per minute / per 24 h) or daily AI budget exceeded.',
    }),
    ApiBadGatewayResponse({
      type: AiErrorResponseDto,
      description:
        'The AI providers failed for mixed reasons (e.g. an unusable answer); retrying may help.',
    }),
    ApiServiceUnavailableResponse({
      type: AiErrorResponseDto,
      headers: {
        'Retry-After': {
          description:
            'Seconds to wait; absent when photo recognition is not configured',
          schema: { type: 'integer' },
        },
      },
      description:
        'AI providers are rate-limited, failing or timing out; all AI call slots of this instance are busy; ' +
        'the photo could not be stored; or photo recognition is not configured (no Retry-After).',
    }),
  );
}

export const ApiCreateBillResponses = () =>
  applyDecorators(
    ApiResponse({
      status: 201,
      type: BillDetailResponseDto,
      description:
        'Bill created; possible_duplicates lists other confirmed bills that may be the same purchase (the bill is saved regardless)',
    }),
    ApiResponse({
      status: 400,
      description:
        'Invalid market or sub-category reference, or a duplicate_of_id that is the bill itself, would make a cycle, or names an original that is not confirmed',
    }),
    ApiResponse({
      status: 404,
      description: 'duplicate_of_id names no bill of the household',
    }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiManualBatchResponses = () =>
  applyDecorators(
    ApiResponse({
      status: 201,
      type: ManualBatchResponseDto,
      description: 'Every row saved as a confirmed bill, in row order',
    }),
    ApiResponse({
      status: 200,
      type: ManualBatchResponseDto,
      description:
        'client_batch_id was used before: the bills that submit saved, deleted ones included; nothing new is saved',
    }),
    ApiExtraModels(ManualBatchErrorResponseDto, ValidationErrorResponseDto),
    ApiBadRequestResponse({
      description:
        'Nothing is saved. A body that fails validation answers with message: string[], each naming its row as rows.N.field. Rows naming a category, sub-category or market the household does not have answer with errors[], one entry per bad row',
      schema: {
        oneOf: [
          { $ref: getSchemaPath(ValidationErrorResponseDto) },
          { $ref: getSchemaPath(ManualBatchErrorResponseDto) },
        ],
      },
    }),
    ApiUnauthorizedResponse({ description: 'Unauthorized' }),
    ApiForbiddenResponse({ description: 'Not a member of the household' }),
    ApiTooManyRequestsResponse({
      description: 'More than 20 batches a minute',
    }),
  );

export const ApiMoveBillsResponses = (): MethodDecorator & ClassDecorator =>
  applyDecorators(
    ApiOkResponse({
      type: MoveBillsResponseDto,
      description:
        'Bills moved; bills already in the target are flagged already_moved',
    }),
    ApiExtraModels(ValidationErrorResponseDto),
    ApiBadRequestResponse({
      description:
        'Either the body fails validation (no bill_ids, more than 100, a non-UUID id): a ValidationErrorResponseDto with message as a list; or the target equals the household in the path: message is the single string "Target household is the source household"',
      schema: {
        oneOf: [
          { $ref: getSchemaPath(ValidationErrorResponseDto) },
          {
            type: 'object',
            properties: {
              statusCode: { type: 'number', example: 400 },
              message: {
                type: 'string',
                example: 'Target household is the source household',
              },
              error: { type: 'string', example: 'Bad Request' },
            },
          },
        ],
      },
    }),
    ApiUnauthorizedResponse({ description: 'Unauthorized' }),
    ApiForbiddenResponse({
      description:
        'Not a member of the household in the path or of the target household, or the target household does not exist',
    }),
    ApiNotFoundResponse({
      type: MoveBillsNotFoundResponseDto,
      description:
        'Some bill ids are live in neither the household in the path nor the target; bill_ids lists them. Nothing is moved',
    }),
    ApiConflictResponse({
      type: MoveBillsConflictResponseDto,
      description:
        'Nothing is moved. conflicts[].reason is one of: status_not_movable, has_duplicates, draft_image_conflict, client_batch_conflict',
    }),
  );

export const ApiListBillsResponses = () =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: BillListResponseDto,
      description: 'Paginated bill list',
    }),
    ApiResponse({
      status: 400,
      description: 'Invalid filter parameters or date_from is after date_to',
    }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiBillsByCategoryResponses = (): ReturnType<
  typeof applyDecorators
> =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: BillsByCategoryResponseDto,
      description:
        "Paginated bills with a line in the category, each with the category's contribution, and the category total over every page",
    }),
    ApiResponse({
      status: 400,
      description:
        'categoryId is not a UUID, invalid filter parameters, date without period_type, or date_from is after date_to',
    }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
    ApiResponse({
      status: 404,
      description: 'The category is not in this household',
    }),
  );

export const ApiBillsByGroupResponses = (): ReturnType<
  typeof applyDecorators
> =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: BillsByGroupResponseDto,
      description:
        "Paginated bills of the period with a line counting against the group's limit, each with that contribution, and the total over every page",
    }),
    ApiResponse({
      status: 400,
      description:
        "groupId is not a UUID, period_type missing or invalid, category_id neither a UUID nor 'none', invalid date or filter parameters, or date_from is after date_to",
    }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
    ApiResponse({
      status: 403,
      description: 'Not a member of the household',
    }),
    ApiResponse({
      status: 404,
      description:
        'The group is not in this household or is deleted, or the category is not in this household',
    }),
  );

export const ApiBillsOutsideLimitsResponses = (): ReturnType<
  typeof applyDecorators
> =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: BillsOutsideLimitsResponseDto,
      description:
        'Paginated bills of the period with a line outside limits, each with that contribution, and the total over every page',
    }),
    ApiResponse({
      status: 400,
      description:
        'period_type missing or invalid, invalid date or filter parameters, or date_from is after date_to',
    }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
    ApiResponse({
      status: 403,
      description: 'Not a member of the household',
    }),
  );

export const ApiGetBillResponses = () =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: BillDetailResponseDto,
      description:
        'Bill retrieved; a draft or confirmed bill lists possible_duplicates, a bill marked as a duplicate returns duplicate_of',
    }),
    ApiResponse({ status: 404, description: 'Bill not found' }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiUpdateBillResponses = () =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: BillDetailResponseDto,
      description: 'Bill updated; returned with its items',
    }),
    ApiResponse({ status: 404, description: 'Bill not found' }),
    ApiResponse({
      status: 400,
      description:
        'Invalid body, unknown market or sub-category, both market_id and new_market, an item id that is not a line of this bill, or a category that cannot be remembered for the market',
    }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiDeleteBillResponses = () =>
  applyDecorators(
    ApiResponse({ status: 204, description: 'Bill soft deleted' }),
    ApiResponse({ status: 404, description: 'Bill not found' }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiListDraftsResponses = () =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: DraftListResponseDto,
      description: 'Draft bills listed with their items, newest first',
    }),
    ApiResponse({ status: 400, description: 'Invalid page or limit' }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiDraftImageResponses = () =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: DraftImageResponseDto,
      description: 'Presigned URL of the draft receipt photo',
    }),
    ApiResponse({ status: 400, description: 'Invalid draft id' }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
    ApiResponse({ status: 403, description: 'Not a member of the household' }),
    ApiResponse({
      status: 404,
      description: 'No draft with an image under this id in the household',
    }),
  );

export const ApiConfirmBillResponses = () =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: BillDetailResponseDto,
      description:
        'Bill confirmed; possible_duplicates lists other confirmed bills that may be the same purchase (the bill is confirmed regardless). ' +
        'A photo bill also replaces the bank expense that is surely the same purchase: replaced_bill names it, unmark-duplicate of it undoes that',
    }),
    ApiResponse({
      status: 404,
      description:
        'Draft bill not found, or duplicate_of_id or replaces_bill_id names no bill of the household',
    }),
    ApiResponse({
      status: 409,
      description: 'Bill is not a draft',
    }),
    ApiResponse({
      status: 400,
      description:
        'Invalid market or sub-category reference, or a duplicate_of_id that is the bill itself, would make a cycle, or names an original that is not confirmed; ' +
        'a replaces_bill_id that is not a confirmed bank expense, or both ids at once',
    }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiMarkDuplicateResponses = () =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: BillDetailResponseDto,
      description:
        'Bill marked as a duplicate; duplicate_of names the original',
    }),
    ApiResponse({
      status: 400,
      description:
        'The bill is its own original, would make a cycle, or the original is a draft',
    }),
    ApiResponse({
      status: 404,
      description: 'Bill or original not found',
    }),
    ApiResponse({
      status: 409,
      description: 'Bill is not confirmed (drafts are marked through confirm)',
    }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiUnmarkDuplicateResponses = (): MethodDecorator &
  ClassDecorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: BillDetailResponseDto,
      description:
        'Bill is confirmed again and counts in totals. A bank expense that was a duplicate of a photo bill is remembered as another purchase: the two are not suggested as duplicates again',
    }),
    ApiResponse({ status: 400, description: 'Bill is not a duplicate' }),
    ApiResponse({ status: 404, description: 'Bill not found' }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiDuplicateSuggestionsResponses = (): MethodDecorator &
  ClassDecorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: DuplicateSuggestionsResponseDto,
      description: 'Pairs of confirmed bills that look like the same purchase',
    }),
    ApiResponse({
      status: 400,
      description: 'Invalid date or date_from is after date_to',
    }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiDismissDuplicateResponses = (): MethodDecorator &
  ClassDecorator =>
  applyDecorators(
    ApiResponse({
      status: 204,
      description:
        'The pair is no longer suggested (also when already dismissed)',
    }),
    ApiResponse({
      status: 400,
      description: 'other_bill_id is the bill itself',
    }),
    ApiResponse({ status: 404, description: 'Either bill not found' }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiDashboardResponses = () =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: BillDashboardResponseDto,
      description: 'Dashboard data retrieved',
    }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
  );

export const ApiSpendingBreakdownResponses = (): MethodDecorator &
  ClassDecorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      type: SpendingBreakdownResponseDto,
      description:
        'Spending as a category → sub-category tree per currency. Totals ' +
        'are sums of receipt line amounts, not of bill totals, and can ' +
        'differ from them by a few cents. in_household_currency holds the ' +
        'same tree converted into the household currency.',
    }),
    ApiResponse({
      status: 400,
      description:
        'Invalid query: unknown period, malformed date, custom without ' +
        'from/to, from after to, or a custom range over 10 years',
    }),
    ApiResponse({ status: 401, description: 'Unauthorized' }),
    ApiResponse({
      status: 403,
      description: 'The user is not a member of the household',
    }),
  );

const BATCH_DISABLED =
  'Batch photo parsing is disabled (BILL_BATCH_ENABLED=false).';

/** Errors shared by parse-photos and retry; every body is AiErrorResponseDto. */
const batchAiErrors = (
  limits: string,
  unavailable: Parameters<typeof ApiServiceUnavailableResponse>[0] = {
    type: AiErrorResponseDto,
    description: BATCH_DISABLED,
  },
) => [
  ApiUnauthorizedResponse({
    type: AiErrorResponseDto,
    description: 'Missing or invalid JWT.',
  }),
  ApiForbiddenResponse({
    type: AiErrorResponseDto,
    description: 'The user is not a member of the household.',
  }),
  ApiTooManyRequestsResponse({
    type: AiErrorResponseDto,
    headers: {
      'Retry-After': {
        description: 'Seconds to wait; absent for the daily AI budget',
        schema: { type: 'integer' },
      },
    },
    description: limits,
  }),
  ApiServiceUnavailableResponse(unavailable),
];

export const ApiParsePhotosResponses = () =>
  applyDecorators(
    ApiAcceptedResponse({
      type: BillBatchResponseDto,
      description:
        'Every photo is stored and queued; results arrive on GET bills/events ' +
        'and in GET bill-batches/:id. Each item becomes a draft or a failed bill.',
    }),
    ApiBadRequestResponse({
      type: AiErrorResponseDto,
      description:
        'No image, more than 20 files, extra fields, or a photo that could not ' +
        'be read ("File <0-based index>: ..."). Nothing is stored or queued.',
    }),
    ApiPayloadTooLargeResponse({
      type: AiErrorResponseDto,
      description: 'A file exceeds 10 MB.',
    }),
    ApiUnsupportedMediaTypeResponse({
      type: AiErrorResponseDto,
      description:
        'A file is not a JPEG, PNG or WebP image ("File <0-based index>: ..."); the client-sent Content-Type is ignored.',
    }),
    ...batchAiErrors(
      'Per-user AI limit (per minute, or per 24 h counting every photo) or daily AI budget exceeded.',
      {
        type: AiErrorResponseDto,
        headers: {
          'Retry-After': {
            description:
              'Seconds to wait; set (5) only when the server is busy',
            schema: { type: 'integer' },
          },
        },
        description:
          `${BATCH_DISABLED} Or too many batch uploads are in progress on ` +
          'this server (BILL_BATCH_MAX_CONCURRENT_UPLOADS); nothing was read ' +
          'or counted, retry after Retry-After seconds.',
      },
    ),
  );

export const ApiBillBatchResponses = () =>
  applyDecorators(
    ApiOkResponse({
      type: BillBatchResponseDto,
      description: 'The batch and the state of each photo, in upload order.',
    }),
    ApiBadRequestResponse({ description: 'The id is not a UUID.' }),
    ApiUnauthorizedResponse({ description: 'Unauthorized' }),
    ApiForbiddenResponse({
      description: 'The user is not a member of the household',
    }),
    ApiNotFoundResponse({ description: 'No such batch in the household' }),
    ApiServiceUnavailableResponse({ description: BATCH_DISABLED }),
  );

export const ApiRetryBillResponses = () =>
  applyDecorators(
    ApiAcceptedResponse({
      type: BillBatchResponseDto,
      description:
        'The photo of the failed bill is queued again in a new one-item batch; the failed bill is deleted.',
    }),
    ApiBadRequestResponse({
      type: AiErrorResponseDto,
      description: 'The id is not a UUID.',
    }),
    ApiNotFoundResponse({
      type: AiErrorResponseDto,
      description: 'No such bill in the household.',
    }),
    ApiConflictResponse({
      type: AiErrorResponseDto,
      description: 'The bill is not a failed bill with a stored photo.',
    }),
    ...batchAiErrors('Per-user AI limit or daily AI budget exceeded.'),
  );

export const ApiBillEventsResponses = () =>
  applyDecorators(
    ApiProduces('text/event-stream'),
    ApiOkResponse({
      description:
        "Server-sent events of the household's photo batches: item.processing, " +
        'item.done, item.failed (data as the batch items, plus batch_id and ' +
        'created_by_user_id) and batch.completed ({ batch_id, total, done, failed, ' +
        'created_by_user_id }). A `ping` event with empty data is sent every 25 s ' +
        'to keep proxies from closing the connection; clients ignore it. The ' +
        'stream ends when the access token expires; reconnect with a fresh token.',
      content: { 'text/event-stream': { schema: { type: 'string' } } },
    }),
    ApiUnauthorizedResponse({ description: 'Unauthorized' }),
    ApiForbiddenResponse({
      description: 'The user is not a member of the household',
    }),
    ApiServiceUnavailableResponse({ description: BATCH_DISABLED }),
  );
