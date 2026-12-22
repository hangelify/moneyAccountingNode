import { applyDecorators } from '@nestjs/common';
import { IsString } from 'class-validator';
import { NormalizeName } from '../transforms/normalize-name';
import { IsSafeName } from './is-safe-name';
import { LengthInCodePoints } from './length-in-code-points';

// Matches the DB CHECK on name length (char_length 1..40).
export const NAME_MAX_LENGTH = 40;

export const NAME_RULES_DESCRIPTION =
  "1–40 characters: letters, digits, spaces, emoji and & - , . ( ) ' /";

/** A category / sub-category / group name: normalized, 1–40 code points, whitelist characters. */
export const NameRules = (): PropertyDecorator =>
  applyDecorators(
    NormalizeName(),
    IsString(),
    LengthInCodePoints(1, NAME_MAX_LENGTH),
    IsSafeName(),
  );
