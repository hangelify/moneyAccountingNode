import {
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { UserThrottlerGuard } from '../ai-gateway';
import { CurrentUser, JwtAuthGuard } from '../auth';
import type { AuthenticatedUser } from '../auth';
import { AiHttpExceptionFilter, AiUsageLimitFilter } from '../bill';
import { CurrentHousehold, HouseholdMemberGuard } from '../household';
import type { HouseholdContext } from '../household';
import { BankImportCategorizeService } from './bank-import-categorize.service';
import { ApiCategorizeBankImportResponses } from './decorators/api-responses.decorator';
import { IMPORT_ID_PARAM } from './decorators/import-id-param';
import { BankImportPreviewDto } from './dto/bank-import-preview.dto';
import { ShopCategorizeErrorFilter } from './shop-categorize-error.filter';

/** The AI route of the bank imports: its limits and its error body are its own. */
@ApiTags('bank-imports')
@Controller('households/:hid/bank-imports')
// The throttler counts per user, so it comes after JwtAuthGuard.
@UseGuards(JwtAuthGuard, HouseholdMemberGuard, UserThrottlerGuard)
// One error body: { statusCode, error, message, request_id }.
@UseFilters(
  ShopCategorizeErrorFilter,
  AiUsageLimitFilter,
  AiHttpExceptionFilter,
)
@ApiBearerAuth('JWT-auth')
export class BankImportCategorizeController {
  constructor(private readonly categories: BankImportCategorizeService) {}

  @Post(':id/categorize')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Ask the AI for the categories of the new shops of an import',
    description:
      'One AI call for up to 300 shops, which takes up to 90 s; the answer is the preview with the suggestions. Call it again while unasked_shops is over 0, and stop at an error: the import stays as it was and can be confirmed without AI. A shop is asked about once, so a repeat with unasked_shops 0 makes no AI call. The AI gets only the cleaned names of the shops and the names of the categories.',
  })
  @ApiParam(IMPORT_ID_PARAM)
  @ApiCategorizeBankImportResponses()
  categorize(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentHousehold() ctx: HouseholdContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<BankImportPreviewDto> {
    return this.categories.categorize({
      householdId: ctx.householdId,
      userId: user.id,
      importId: id,
    });
  }
}
