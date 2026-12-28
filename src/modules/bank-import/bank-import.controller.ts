import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth';
import { CurrentHousehold, HouseholdMemberGuard } from '../household';
import type { HouseholdContext } from '../household';
import { BankImportService } from './bank-import.service';
import { BankImportPreviewService } from './bank-import-preview.service';
import {
  ApiCancelBankImportResponses,
  ApiGetBankImportResponses,
  ApiGetBankImportPreviewResponses,
  ApiListBankImportsResponses,
} from './decorators/api-responses.decorator';
import { BankImportPreviewDto } from './dto/bank-import-preview.dto';
import {
  BankImportDetailDto,
  BankImportDto,
} from './dto/bank-import-response.dto';

const IMPORT_ID_PARAM = {
  name: 'id',
  description: 'Bank import unique identifier',
  example: '123e4567-e89b-12d3-a456-426614174000',
};

@ApiTags('bank-imports')
@Controller('households/:hid/bank-imports')
@UseGuards(JwtAuthGuard, HouseholdMemberGuard)
@ApiBearerAuth('JWT-auth')
export class BankImportController {
  constructor(
    private readonly imports: BankImportService,
    private readonly previews: BankImportPreviewService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List bank statement imports' })
  @ApiListBankImportsResponses()
  list(@CurrentHousehold() ctx: HouseholdContext): Promise<BankImportDto[]> {
    return this.imports.list(ctx.householdId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Read a bank statement import with its rows' })
  @ApiParam(IMPORT_ID_PARAM)
  @ApiGetBankImportResponses()
  get(
    @CurrentHousehold() ctx: HouseholdContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<BankImportDetailDto> {
    return this.imports.get(ctx.householdId, id);
  }

  @Get(':id/preview')
  @ApiOperation({ summary: 'Preview an import that waits for confirming' })
  @ApiParam(IMPORT_ID_PARAM)
  @ApiGetBankImportPreviewResponses()
  preview(
    @CurrentHousehold() ctx: HouseholdContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<BankImportPreviewDto> {
    return this.previews.get(ctx.householdId, id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Cancel an import that is not confirmed yet and delete its rows',
  })
  @ApiParam(IMPORT_ID_PARAM)
  @ApiCancelBankImportResponses()
  cancel(
    @CurrentHousehold() ctx: HouseholdContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.imports.cancel(ctx.householdId, id);
  }
}
