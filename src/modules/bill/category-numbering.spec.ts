import { numberCategories } from './category-numbering';
import type { Category } from '../../entities/category.entity';
import type { SubCategory } from '../../entities/sub-category.entity';

const cat = (id: string, name: string): Category => ({ id, name }) as Category;
const sub = (id: string, name: string, category: Category): SubCategory =>
  ({ id, name, category }) as SubCategory;

describe('numberCategories', () => {
  const food = cat('c1', 'Food');
  const home = cat('c2', 'Home');
  const subs = [
    sub('s1', 'Bread', food),
    sub('s2', 'Milk', food),
    sub('s3', 'Bread', home),
  ];

  it('is identical for shuffled input', () => {
    const a = numberCategories([food, home], subs);
    const b = numberCategories([home, food], [...subs].reverse());
    expect(b.subcategories).toEqual(a.subcategories);
    expect(b.categories).toEqual(a.categories);
  });

  it('sorts by code point, not locale', () => {
    const r = numberCategories([cat('a', 'Éclair'), cat('b', 'Eclair')], []);
    expect(r.categories.map((c) => c.category)).toEqual(['Eclair', 'Éclair']);
    // localeCompare would put 'a' before 'B'; code order puts 'B' first.
    const r2 = numberCategories([cat('x', 'a'), cat('y', 'B')], []);
    expect(r2.categories.map((c) => c.category)).toEqual(['B', 'a']);
  });

  it('keeps distinct numbers for equal sub names in different categories', () => {
    const r = numberCategories([food, home], subs);
    const bread = r.subcategories.filter((s) => s.sub === 'Bread');
    expect(bread).toHaveLength(2);
    expect(bread[0]?.n).not.toBe(bread[1]?.n);
    expect(r.subByNumber.get(bread[0]?.n ?? 0)?.id).toBe('s1');
  });

  it('numbers categories after sub-categories', () => {
    const r = numberCategories([food, home], subs);
    expect(r.subcategories.map((s) => s.n)).toEqual([1, 2, 3]);
    expect(r.categories.map((c) => c.n)).toEqual([4, 5]);
    expect(r.categoryByNumber.get(4)?.id).toBe('c1');
  });
});
