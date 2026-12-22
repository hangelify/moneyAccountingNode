import { isSafeName } from '../../common/validators/is-safe-name';
import { normalizeName } from '../../common/transforms/normalize-name';
import { NAME_MAX_LENGTH } from '../../common/validators/name-rules';
import { DEFAULT_CATEGORY_GROUPS, DEFAULT_CATEGORY_TREE } from './defaults';

// The seeded names must satisfy the same rule as a user's input (HAN-57),
// otherwise seeding would break the DB length check or later edits.
const names: string[] = [
  ...DEFAULT_CATEGORY_GROUPS.map((g) => g.name),
  ...DEFAULT_CATEGORY_TREE.flatMap((c) => [
    c.name,
    ...c.subCategories.map((s) => s.name),
  ]),
];

describe('default category names', () => {
  it('has names to check', () => {
    expect(names.length).toBeGreaterThan(0);
  });

  it.each(names)('%p follows the safe-name rule', (name) => {
    const length = Array.from(name).length;
    expect(normalizeName(name)).toBe(name);
    expect(length).toBeGreaterThanOrEqual(1);
    expect(length).toBeLessThanOrEqual(NAME_MAX_LENGTH);
    expect(isSafeName(name)).toBe(true);
  });
});
