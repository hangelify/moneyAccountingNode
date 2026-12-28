import {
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
import { BankImportPreviewService } from './bank-import-preview.service';
import { BankImportUploadService } from './bank-import-upload.service';
import {
  ApiCancelBankImportResponses,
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
import { MAX_STATEMENT_BYTES } from './statement/read-statement';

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
    private readonly uploads: BankImportUploadService,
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
