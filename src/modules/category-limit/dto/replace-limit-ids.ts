import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsOptional,
  IsUUID,
} from 'class-validator';

const MAX_REPLACED_LIMITS = 1000;

/** The `replace_limit_ids` field: limits the client agrees to end (HAN-169). */
export const ReplaceLimitIds = (): PropertyDecorator =>
  applyDecorators(
    ApiPropertyOptional({
      type: [String],
      format: 'uuid',
      maxItems: MAX_REPLACED_LIMITS,
      uniqueItems: true,
      description:
        "Ids of the limits from a 409's `conflicts` to end at the start of the new limit's period",
    }),
    IsOptional(),
    IsArray(),
    ArrayMaxSize(MAX_REPLACED_LIMITS),
    ArrayUnique(),
    IsUUID('4', { each: true }),
  );
