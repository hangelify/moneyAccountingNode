import { Transform } from 'class-transformer';

// HAN-57: NFKC (folds fullwidth forms, ligatures, NBSP and other spaces to
// U+0020), then trim and collapse only the plain space. Line breaks and tabs
// are left for isSafeName to reject. Typographic apostrophes and dashes (smart
// punctuation from phone keyboards) are folded to ASCII ' and - so the
// whitelist stays exact.
export function normalizeName(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u02BC\u2032]/g, "'")
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/ {2,}/g, ' ')
    .replace(/^ | $/g, '');
}

// Runs before validation; non-strings pass through for the type validators.
export const NormalizeName = (): PropertyDecorator =>
  Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? normalizeName(value) : value,
  );
