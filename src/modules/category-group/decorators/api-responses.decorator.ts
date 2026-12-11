import { applyDecorators } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { LimitConflictDto } from '../../category-limit';
import {
  CategoryGroupDto,
  CategoryGroupListDto,
  CategoryGroupWithCategoriesDto,
} from '../dto/category-group-response.dto';

const unauthorized = (): MethodDecorator & ClassDecorator =>
  ApiResponse({ status: 401, description: 'Unauthorized' });

const forbidden = (): MethodDecorator & ClassDecorator =>
  ApiResponse({ status: 403, description: 'Not a member of the household' });

const badRequest = (): MethodDecorator & ClassDecorator =>
  ApiResponse({
    status: 400,
    description:
      'Invalid input: name of 1–40 characters without line breaks, control or invisible characters; sort_order an integer ≥ 0',
  });

const notFound = (): MethodDecorator & ClassDecorator =>
  ApiResponse({ status: 404, description: 'Category group not found' });

const conflict = (): MethodDecorator & ClassDecorator =>
  ApiResponse({
    status: 409,
    description:
      'A group with this name (case-insensitive) already exists in the household',
  });

export const ApiListCategoryGroupsResponses = (): MethodDecorator &
  ClassDecorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description: 'Groups with their categories, and the ungrouped categories',
      type: CategoryGroupListDto,
    }),
    unauthorized(),
    forbidden(),
  );

export const ApiCreateCategoryGroupResponses = (): MethodDecorator &
  ClassDecorator =>
  applyDecorators(
    ApiResponse({
      status: 201,
      description: 'Group created',
      type: CategoryGroupDto,
    }),
    badRequest(),
    conflict(),
    unauthorized(),
    forbidden(),
  );

export const ApiUpdateCategoryGroupResponses = (): MethodDecorator &
  ClassDecorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description: 'Group updated',
      type: CategoryGroupDto,
    }),
    badRequest(),
    notFound(),
    conflict(),
    unauthorized(),
    forbidden(),
  );

export const ApiDeleteCategoryGroupResponses = (): MethodDecorator &
  ClassDecorator =>
  applyDecorators(
    ApiResponse({
      status: 204,
      description: 'Group deleted; its categories are now ungrouped',
    }),
    notFound(),
    unauthorized(),
    forbidden(),
  );

export const ApiAssignCategoriesResponses = (): MethodDecorator &
  ClassDecorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description: 'The group with all its categories',
      type: CategoryGroupWithCategoriesDto,
    }),
    ApiResponse({
      status: 400,
      description:
        'category_ids is not a list of 1–100 different uuids, or replace_limit_ids not one of at most 1000',
    }),
    ApiResponse({
      status: 404,
      description:
        'The group or some categories were not found; nothing was moved',
    }),
    ApiResponse({
      status: 409,
      description:
        "`move_conflicts_with_group_limit`: the group and some of the categories have limits in force today; nothing was moved. Repeat with the ids of `conflicts` in `replace_limit_ids` to end them at the start of the current period of the group's limit; their versions starting later are deleted",
      type: LimitConflictDto,
    }),
    unauthorized(),
    forbidden(),
  );

export const ApiRemoveCategoryResponses = (): MethodDecorator &
  ClassDecorator =>
  applyDecorators(
    ApiResponse({ status: 204, description: 'The category is now ungrouped' }),
    ApiResponse({ status: 400, description: 'An id is not a uuid' }),
    ApiResponse({
      status: 404,
      description: 'Group not found, or the category is not in it',
    }),
    unauthorized(),
    forbidden(),
  );
