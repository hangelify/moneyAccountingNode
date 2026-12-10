import { applyDecorators } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import {
  CategoryGroupDto,
  CategoryGroupListDto,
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
