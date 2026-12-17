import { applyDecorators } from '@nestjs/common';
import { ApiResponse } from '@nestjs/swagger';
import { CategoryLimitDto } from '../dto/category-limit.dto';
import { LimitConflictDto } from '../dto/limit-conflict.dto';
import {
  LimitReportCategoryDto,
  LimitReportGroupDto,
  LimitReportDto,
} from '../dto/limit-report.dto';

type Decorator = MethodDecorator & ClassDecorator;

const ApiUnauthorizedResponse = (): Decorator =>
  ApiResponse({ status: 401, description: 'Unauthorized' });

const ApiForbiddenResponse = (): Decorator =>
  ApiResponse({ status: 403, description: 'Not a member of the household' });

const ApiBadRequestResponse = (description: string): Decorator =>
  ApiResponse({ status: 400, description });

const ApiNotFoundResponse = (description: string): Decorator =>
  ApiResponse({ status: 404, description });

const REPLACING =
  'Repeat with the ids of `conflicts` in `replace_limit_ids` to replace these limits: they end at the start of the current period of the new limit, and their versions starting later are deleted. Replacing the limit of a group leaves its other categories without one. A limit set, changed or removed meanwhile answers a new 409';

const ApiLimitRuleResponse = (alreadyLimited = ''): Decorator =>
  ApiResponse({
    status: 409,
    description: `${alreadyLimited}\`group_has_category_limits\`: categories of the group have limits; \`category_in_limited_group\`: the group of the category has one. ${REPLACING}`,
    type: LimitConflictDto,
  });

export const ApiListCategoryLimitsResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description:
        'Limits in force today (one per target), or every version with include_history=true; groups first, then categories. Limits of deleted groups are left out',
      type: [CategoryLimitDto],
    }),
    ApiBadRequestResponse('include_history is not true or false'),
    ApiUnauthorizedResponse(),
    ApiForbiddenResponse(),
  );

export const ApiCreateCategoryLimitResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 201,
      description:
        'Limit created; applies from the start of the current period',
      type: CategoryLimitDto,
    }),
    ApiBadRequestResponse(
      'Invalid amount (positive, at most 2 decimals) or period_type, an unknown field such as currency, or malformed id',
    ),
    ApiNotFoundResponse(
      'Category or category group not found in the household',
    ),
    ApiLimitRuleResponse(
      'The category or category group already has a limit; use PUT (no `reason`). Or, with `reason`, ',
    ),
    ApiUnauthorizedResponse(),
    ApiForbiddenResponse(),
  );

export const ApiUpdateCategoryLimitResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description: 'Limit replaced; returns the new open version',
      type: CategoryLimitDto,
    }),
    ApiBadRequestResponse('Invalid amount or period_type, or malformed id'),
    ApiNotFoundResponse(
      'Category or category group not found in the household, or it has no open limit',
    ),
    ApiLimitRuleResponse(),
    ApiUnauthorizedResponse(),
    ApiForbiddenResponse(),
  );

export const ApiDeleteCategoryLimitResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description:
        'Limit closed at the end of its current period; returns the closed version, which has a new id',
      type: CategoryLimitDto,
    }),
    ApiBadRequestResponse('Malformed id'),
    ApiNotFoundResponse(
      'Category or category group not found in the household, or it has no open limit',
    ),
    ApiUnauthorizedResponse(),
    ApiForbiddenResponse(),
  );

export const ApiLimitReportResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description:
        'Categories and category groups with a limit in the period: limit with carry-over, spent, remaining, a group broken down by category; totals and spending outside the limits',
      type: LimitReportDto,
    }),
    ApiBadRequestResponse(
      'Missing or unknown period_type, or date is not a YYYY-MM-DD calendar day',
    ),
    ApiUnauthorizedResponse(),
    ApiForbiddenResponse(),
  );

export const ApiSetCarryOverResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description:
        "Mark set or removed (idempotent); returns the category's report row of the period the marked one carries to (the next period, possibly of another period type), or of the marked period when it carries nowhere",
      type: LimitReportCategoryDto,
    }),
    ApiBadRequestResponse(
      'Invalid body or malformed id; period_start is not the start of a period of the type, or is a future period',
    ),
    ApiNotFoundResponse(
      'Category not found in the household, or it has no limit of the type in that period',
    ),
    ApiUnauthorizedResponse(),
    ApiForbiddenResponse(),
  );
export const ApiSetGroupCarryOverResponses = (): Decorator =>
  applyDecorators(
    ApiResponse({
      status: 200,
      description:
        "Mark set or removed (idempotent); returns the group's report row of the period the marked one carries to (the next period, possibly of another period type), or of the marked period when it carries nowhere",
      type: LimitReportGroupDto,
    }),
    ApiBadRequestResponse(
      'Invalid body or malformed id; period_start is not the start of a period of the type, or is a future period',
    ),
    ApiNotFoundResponse(
      'Group not found in the household or deleted, or it has no limit of the type in that period',
    ),
    ApiUnauthorizedResponse(),
    ApiForbiddenResponse(),
  );
