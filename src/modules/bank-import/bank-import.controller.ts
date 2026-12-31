import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseFilePipe,
  ParseUUIDPipe,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, JwtAuthGuard } from '../auth';
import type { AuthenticatedUser } from '../auth';
import { CurrentHousehold, HouseholdMemberGuard } from '../household';
import type { HouseholdContext } from '../household';
import { BankImportService } from './bank-import.service';
import { BankImportConfirmService } from './bank-import-confirm.service';
import { BankImportPreviewService } from './bank-import-preview.service';
import { BankImportUploadService } from './bank-import-upload.service';
import { IMPORT_ID_PARAM } from './decorators/import-id-param';
import {
  ApiCancelBankImportResponses,
  ApiConfirmBankImportResponses,
  ApiGetBankImportResponses,
  ApiGetBankImportPreviewResponses,
  ApiListBankImportsResponses,
  ApiUploadStatementResponses,
} from './decorators/api-responses.decorator';
import { BankImportPreviewDto } from './dto/bank-import-preview.dto';
import {
  BankImportDetailDto,
  BankImportDto,
} from './dto/bank-import-response.dto';
import { ConfirmBankImportDto } from './dto/confirm-bank-import.dto';
import { MAX_STATEMENT_BYTES } from './statement/read-statement';

@ApiTags('bank-imports')
@Controller('households/:hid/bank-imports')
@UseGuards(JwtAuthGuard, HouseholdMemberGuard)
@ApiBearerAuth('JWT-auth')
export class BankImportController {
  constructor(
    private readonly imports: BankImportService,
    private readonly previews: BankImportPreviewService,
    private readonly uploads: BankImportUploadService,
    private readonly confirmations: BankImportConfirmService,
  ) {}

  @Post()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  // Multer stops buffering at the size limit and answers 413.
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_STATEMENT_BYTES, files: 1, fields: 0 },
    }),
  )
  @ApiOperation({
    summary: 'Upload a bank statement and get its preview',
    description:
      'A PDF of maib, at most 5 MB. The file is read at once and never stored.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
      required: ['file'],
    },
  })
  @ApiUploadStatementResponses()
  upload(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentHousehold() ctx: HouseholdContext,
    @UploadedFile(new ParseFilePipe()) file: Express.Multer.File,
  ): Promise<BankImportPreviewDto> {
    return this.uploads.upload({
      householdId: ctx.householdId,
      userId: user.id,
      file: file.buffer,
    });
  }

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

  @Post(':id/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Turn a pending import into bills by the decisions about its rows',
    description:
      'All or nothing. A bill is in the currency of the purchase; in the currency of the account it is the debited amount, fee included. Without a decision a new row that surely matches a bill of the household (linked in the preview) is linked to it, any other new row, maybe_linked too, becomes a bill, and the rest stay as they are. link puts the operation on a bill the household has: main says which of the two is counted, and the shop of the bill remembers the name the bank gave. An entry of shops puts all purchases of an unknown shop into a shop of the household, which remembers the name; its category then acts instead of the suggested one. A confirmed import answers with its current counts, and the decisions and shops do nothing.',
  })
  @ApiParam(IMPORT_ID_PARAM)
  @ApiConfirmBankImportResponses()
  confirm(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentHousehold() ctx: HouseholdContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmBankImportDto,
  ): Promise<BankImportDto> {
    return this.confirmations.confirm({
      householdId: ctx.householdId,
      userId: user.id,
      importId: id,
      decisions: dto.decisions,
      shops: dto.shops,
    });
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
