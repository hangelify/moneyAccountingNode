import { applyDecorators } from '@nestjs/common';
import { IsInt, Max, Min } from 'class-validator';
import {
  NAME_MAX_LENGTH,
  NameRules,
} from '../../../common/validators/name-rules';

export const GROUP_NAME_MAX_LENGTH = NAME_MAX_LENGTH;

/** A group name: the shared safe-name rule. */
export const GroupNameRules = (): PropertyDecorator => NameRules();

/** A position in the list: an integer from 0. */
export const SortOrderRules = (): PropertyDecorator =>
  applyDecorators(IsInt(), Min(0), Max(Number.MAX_SAFE_INTEGER));
