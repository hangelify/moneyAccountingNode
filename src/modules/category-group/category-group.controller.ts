import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth';
import { CurrentHousehold, HouseholdMemberGuard } from '../household';
import type { HouseholdContext } from '../household';
import { CategoryGroupService } from './category-group.service';
import { CreateCategoryGroupDto } from './dto/create-category-group.dto';
import {
  CategoryGroupDto,
  CategoryGroupListDto,
} from './dto/category-group-response.dto';
import {
  ApiCreateCategoryGroupResponses,
  ApiListCategoryGroupsResponses,
} from './decorators/api-responses.decorator';

@ApiTags('category-groups')
@Controller('households/:hid/category-groups')
@UseGuards(JwtAuthGuard, HouseholdMemberGuard)
@ApiBearerAuth('JWT-auth')
export class CategoryGroupController {
  constructor(private readonly groups: CategoryGroupService) {}

  @Get()
  @ApiOperation({
    summary: 'List category groups with their categories, and ungrouped ones',
  })
  @ApiListCategoryGroupsResponses()
  list(
    @CurrentHousehold() ctx: HouseholdContext,
  ): Promise<CategoryGroupListDto> {
    return this.groups.list(ctx.householdId);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a category group' })
  @ApiCreateCategoryGroupResponses()
  create(
    @CurrentHousehold() ctx: HouseholdContext,
    @Body() dto: CreateCategoryGroupDto,
  ): Promise<CategoryGroupDto> {
    return this.groups.create(ctx.householdId, dto);
  }
}
