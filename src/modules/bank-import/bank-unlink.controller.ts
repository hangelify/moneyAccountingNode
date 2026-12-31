import {
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser, JwtAuthGuard } from '../auth';
import type { AuthenticatedUser } from '../auth';
import { BillCrudService, BillDetailResponseDto } from '../bill';
import { CurrentHousehold, HouseholdMemberGuard } from '../household';
import type { HouseholdContext } from '../household';
import { BankUnlinkService } from './bank-unlink.service';
import { ApiUnlinkBankTransactionResponses } from './decorators/api-responses.decorator';

/** A route of a bill; it is here because it writes the rows of a statement. */
@ApiTags('bills')
@Controller('households/:hid/bills')
@UseGuards(JwtAuthGuard, HouseholdMemberGuard)
@ApiBearerAuth('JWT-auth')
export class BankUnlinkController {
  constructor(
    private readonly links: BankUnlinkService,
    private readonly bills: BillCrudService,
  ) {}

  @Post(':id/unlink-bank-transaction')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Undo a link of a bank operation to a bill',
    description:
      "For a bill whose bank_transaction has linked: true. The operation becomes a bank expense of its own in the bill's household, as at a confirmation without a decision, and the two are not suggested as duplicates. The bill stays as it is, and the shop keeps the bank's name. When bank_transaction has other_household, the statement is of another household, whose operation the members of this one will see as an expense.",
  })
  @ApiParam({
    name: 'id',
    description: 'Bill unique identifier',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @ApiUnlinkBankTransactionResponses()
  async unlink(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentHousehold() ctx: HouseholdContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<BillDetailResponseDto> {
    const { householdId } = ctx;
    await this.links.unlink({ householdId, userId: user.id, billId: id });
    return this.bills.getBill(id, householdId, user.id);
  }
}
