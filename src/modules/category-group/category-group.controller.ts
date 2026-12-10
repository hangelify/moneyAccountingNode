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
import { CategoryGroupService } from './category-group.service';
import { CreateCategoryGroupDto } from './dto/create-category-group.dto';
import { UpdateCategoryGroupDto } from './dto/update-category-group.dto';
import {
  CategoryGroupDto,
  CategoryGroupListDto,
} from './dto/category-group-response.dto';
import {
  ApiCreateCategoryGroupResponses,
  ApiDeleteCategoryGroupResponses,
  ApiListCategoryGroupsResponses,
  ApiUpdateCategoryGroupResponses,
} from './decorators/api-responses.decorator';

const GROUP_ID_PARAM = {
  name: 'id',
  description: 'Category group unique identifier',
  example: '123e4567-e89b-12d3-a456-426614174000',
};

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

  @Put(':id')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rename and/or move a category group' })
  @ApiParam(GROUP_ID_PARAM)
  @ApiUpdateCategoryGroupResponses()
  update(
    @CurrentHousehold() ctx: HouseholdContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCategoryGroupDto,
  ): Promise<CategoryGroupDto> {
    return this.groups.update(id, ctx.householdId, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete a category group; its categories become ungrouped',
  })
  @ApiParam(GROUP_ID_PARAM)
  @ApiDeleteCategoryGroupResponses()
  remove(
    @CurrentHousehold() ctx: HouseholdContext,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    return this.groups.remove(id, ctx.householdId);
  }
}
