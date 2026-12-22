import type { Category } from '../../entities/category.entity';
import type { SubCategory } from '../../entities/sub-category.entity';

export interface NumberedSubCategory {
  n: number;
  category: string;
  sub: string;
}
export interface NumberedCategory {
  n: number;
  category: string;
}
export interface CategoryNumbering {
  subcategories: NumberedSubCategory[];
  categories: NumberedCategory[];
  subByNumber: Map<number, SubCategory>;
  categoryByNumber: Map<number, Category>;
}

// UTF-16 code unit order (deterministic), not locale: the same tree always gets the same numbers.
function cmp(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/**
 * Numbers the household's tree for one request: sub-categories 1..S,
 * categories S+1..S+C. Numbers are not persisted.
 */
export function numberCategories(
  cats: Category[],
  subs: SubCategory[],
): CategoryNumbering {
  const sortedSubs = [...subs].sort(
    (a, b) =>
      cmp(a.category.name, b.category.name) ||
      cmp(a.name, b.name) ||
      cmp(a.id, b.id),
  );
  const sortedCats = [...cats].sort(
    (a, b) => cmp(a.name, b.name) || cmp(a.id, b.id),
  );
  const subByNumber = new Map<number, SubCategory>();
  const categoryByNumber = new Map<number, Category>();
  const subcategories = sortedSubs.map((s, i) => {
    subByNumber.set(i + 1, s);
    return { n: i + 1, category: s.category.name, sub: s.name };
  });
  const offset = sortedSubs.length;
  const categories = sortedCats.map((c, i) => {
    categoryByNumber.set(offset + i + 1, c);
    return { n: offset + i + 1, category: c.name };
  });
  return { subcategories, categories, subByNumber, categoryByNumber };
}
