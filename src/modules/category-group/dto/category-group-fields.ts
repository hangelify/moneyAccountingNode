import { applyDecorators } from '@nestjs/common';
import { IsInt, IsString, Max, Min } from 'class-validator';
import { IsSafeName } from '../../../common/validators/is-safe-name';
import { LengthInCodePoints } from '../../../common/validators/length-in-code-points';
import { TrimString } from '../../../common/transforms/trim-string';

// Matches the category_groups_name_length_check (char_length 1..40).
export const GROUP_NAME_MAX_LENGTH = 40;

/** A group name: trimmed, 1–40 code points, one line of visible text. */
export const GroupNameRules = (): PropertyDecorator =>
  applyDecorators(
    TrimString(),
    IsString(),
    LengthInCodePoints(1, GROUP_NAME_MAX_LENGTH),
    IsSafeName(),
  );

/** A position in the list: an integer from 0. */
export const SortOrderRules = (): PropertyDecorator =>
  applyDecorators(IsInt(), Min(0), Max(Number.MAX_SAFE_INTEGER));
