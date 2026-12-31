// Public API of the bill module.
// Other modules import from here, never from files inside the module.
// The Nest module is not exported here: import it from ./<m>.module, so
// loading this barrel never pulls the module graph (and its cycles) in.

export {
  assignBills,
  type BankMatch,
  type CandidateBill,
  type ChargeToMatch,
} from './bank-bill-assign';
export { billedSum, type MatchReason } from './bank-bill-match';
export { type BankExpense, BankBillService } from './bank-bill.service';
export { BankLinkService } from './bank-link.service';
// Public for the tests that build BankLinkService.
export { BillDuplicatesService } from './bill-duplicates.service';
// Public for the tests of bills moved with a bank operation.
export { BillMoveService } from './bill-move.service';
export type { BillBatchResponseDto } from './batch/dto/bill-batch-response.dto';
export type { BillDashboardResponseDto } from './dto/bill-dashboard.dto';
export {
  BillDetailResponseDto,
  type DraftListResponseDto,
} from './dto/bill-detail-response.dto';
export {
  type DuplicateSuggestionsResponseDto,
  PossibleDuplicateDto,
} from './dto/bill-duplicates.dto';
export type { BillListResponseDto } from './dto/bill-list-response.dto';
export { ManualBatchPartDto } from './dto/manual-batch.dto';
export {
  ManualBatchErrorResponseDto,
  type ManualBatchResponseDto,
  type ManualBatchRowErrorDto,
  ValidationErrorResponseDto,
} from './dto/manual-batch-response.dto';
export type { SpendingBreakdownResponseDto } from './dto/spending-breakdown.dto';
export { BILL_PHOTO_QUEUE } from './batch/bill-batch.env';
export { BillEventsPublisher } from './batch/bill-events.publisher';
export { MAX_UPLOAD_BYTES } from './receipt-image';
export { ParsedAndCategorizedBillSchema } from './tasks/schemas/parsed-and-categorized-bill.schema';
export { ParsedBillSchema } from './tasks/schemas/parsed-bill.schema';
export { BillPhotoProcessor } from './batch/bill-photo.processor';
export type { BillAiOrchestrator } from './bill-ai.orchestrator';
export { AiErrorResponseDto } from './dto/parsed-bill-response.dto';
export {
  AiGatewayErrorFilter,
  type AiErrorTexts,
} from './filters/ai-gateway-error.filter';
export { AiHttpExceptionFilter } from './filters/ai-http-exception.filter';
export { AiUsageLimitFilter } from './filters/ai-usage-limit.filter';
export { BillCrudService } from './bill-crud.service';
export { BillPhotoService } from './bill-photo.service';
export { SpendingBreakdownService } from './spending-breakdown.service';
export {
  billRateDays,
  currencyFactorLateral,
  fetchUnconverted,
  householdConversionJoin,
} from './household-conversion';
export { UnconvertedDto } from './dto/household-conversion.dto';
export { lineTargetSql } from './limited-categories';
export {
  type BatchRefs,
  liveTarget,
  loadBatchRefs,
  rejectRows,
} from './manual-batch-lines';
export { type CategoryNumbering, numberCategories } from './category-numbering';
