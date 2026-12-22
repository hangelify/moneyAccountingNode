import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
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
import { CurrentHousehold, HouseholdMemberGuard } from '../household';
import type { HouseholdContext } from '../household';
import { CategoryLimitService } from './category-limit.service';
import { LimitReportService } from './limit-report.service';
import {
  CategoryLimitDto,
  CreateCategoryLimitDto,
  ListCategoryLimitsQueryDto,
  UpdateCategoryLimitDto,
} from './dto/category-limit.dto';
import {
  LimitReportCategoryDto,
  LimitReportGroupDto,
  LimitReportDto,
  LimitReportQueryDto,
} from './dto/limit-report.dto';
import { SetCarryOverDto } from './dto/carry-over.dto';
import {
  ApiCreateCategoryLimitResponses,
  ApiDeleteCategoryLimitResponses,
  ApiLimitReportResponses,
  ApiListCategoryLimitsResponses,
  ApiSetCarryOverResponses,
  ApiSetGroupCarryOverResponses,
  ApiUpdateCategoryLimitResponses,
} from './decorators/api-responses.decorator';

const CATEGORY_ID_PARAM = {
  name: 'categoryId',
  description: 'Category whose limit is addressed',
  example: '123e4567-e89b-12d3-a456-426614174000',
};

const GROUP_ID_PARAM = {
  name: 'groupId',
  description: 'Category group whose limit is addressed',
  example: '123e4567-e89b-12d3-a456-426614174000',
};

@ApiTags('category-limits')
@Controller('households/:hid/category-limits')
@UseGuards(JwtAuthGuard, HouseholdMemberGuard)
@ApiBearerAuth('JWT-auth')
export class CategoryLimitController {
  constructor(
    private readonly limits: CategoryLimitService,
    private readonly reports: LimitReportService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'List spending limits of groups and categories' })
  @ApiListCategoryLimitsResponses()
  list(
    @CurrentHousehold() ctx: HouseholdContext,
    @Query() query: ListCategoryLimitsQueryDto,
  ): Promise<CategoryLimitDto[]> {
    return this.limits.list(ctx.householdId, query.include_history ?? false);
  }

  // Before the `:categoryId` routes, so `report` is never taken for an id.
  @Get('report')
  @ApiOperation({
    summary: 'Spending against category limits of one period, with carry-over',
  })
  @ApiLimitReportResponses()
  report(
    @CurrentHousehold() ctx: HouseholdContext,
    @Query() query: LimitReportQueryDto,
  ): Promise<LimitReportDto> {
    return this.reports.report(ctx.householdId, query.period_type, query.date);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Set a limit on a category that has none' })
  @ApiCreateCategoryLimitResponses()
  create(
    @CurrentHousehold() ctx: HouseholdContext,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateCategoryLimitDto,
  ): Promise<CategoryLimitDto> {
    return this.limits.create(ctx.householdId, user.id, dto);
  }

  @Put(':categoryId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Replace a category's limit" })
  @ApiParam(CATEGORY_ID_PARAM)
  @ApiUpdateCategoryLimitResponses()
  update(
    @CurrentHousehold() ctx: HouseholdContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('categoryId', ParseUUIDPipe) categoryId: string,
    @Body() dto: UpdateCategoryLimitDto,
  ): Promise<CategoryLimitDto> {
    return this.limits.update(ctx.householdId, user.id, categoryId, dto);
  }

  @Put(':categoryId/carry-over')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Mark or unmark a period: do not carry its limit balance to the next one',
  })
  @ApiParam(CATEGORY_ID_PARAM)
  @ApiSetCarryOverResponses()
  setCarryOver(
    @CurrentHousehold() ctx: HouseholdContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('categoryId', ParseUUIDPipe) categoryId: string,
    @Body() dto: SetCarryOverDto,
  ): Promise<LimitReportCategoryDto> {
    return this.reports.setCarryOver(ctx.householdId, user.id, categoryId, dto);
  }

  @Delete(':categoryId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Remove a category's limit at the end of its period",
  })
  @ApiParam(CATEGORY_ID_PARAM)
  @ApiDeleteCategoryLimitResponses()
  remove(
    @CurrentHousehold() ctx: HouseholdContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('categoryId', ParseUUIDPipe) categoryId: string,
  ): Promise<CategoryLimitDto> {
    return this.limits.remove(ctx.householdId, user.id, categoryId);
  }

  @Post('groups/:groupId')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Set a limit on a category group that has none' })
  @ApiParam(GROUP_ID_PARAM)
  @ApiCreateCategoryLimitResponses()
  createForGroup(
    @CurrentHousehold() { householdId }: HouseholdContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Body() dto: UpdateCategoryLimitDto,
  ): Promise<CategoryLimitDto> {
    return this.limits.createForGroup({ householdId, groupId }, user.id, dto);
  }

  @Put('groups/:groupId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Replace a category group's limit" })
  @ApiParam(GROUP_ID_PARAM)
  @ApiUpdateCategoryLimitResponses()
  updateForGroup(
    @CurrentHousehold() { householdId }: HouseholdContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Body() dto: UpdateCategoryLimitDto,
  ): Promise<CategoryLimitDto> {
    return this.limits.updateForGroup({ householdId, groupId }, user.id, dto);
  }

  @Put('groups/:groupId/carry-over')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      "Mark or unmark a period of a group's limit: do not carry its balance to the next one",
  })
  @ApiParam(GROUP_ID_PARAM)
  @ApiSetGroupCarryOverResponses()
  setGroupCarryOver(
    @CurrentHousehold() ctx: HouseholdContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('groupId', ParseUUIDPipe) groupId: string,
    @Body() dto: SetCarryOverDto,
  ): Promise<LimitReportGroupDto> {
    return this.reports.setGroupCarryOver(
      ctx.householdId,
      user.id,
      groupId,
      dto,
    );
  }

  @Delete('groups/:groupId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Remove a category group's limit at the end of its period",
  })
  @ApiParam(GROUP_ID_PARAM)
  @ApiDeleteCategoryLimitResponses()
  removeForGroup(
    @CurrentHousehold() { householdId }: HouseholdContext,
    @CurrentUser() user: AuthenticatedUser,
    @Param('groupId', ParseUUIDPipe) groupId: string,
  ): Promise<CategoryLimitDto> {
    return this.limits.removeForGroup({ householdId, groupId }, user.id);
  }
}
