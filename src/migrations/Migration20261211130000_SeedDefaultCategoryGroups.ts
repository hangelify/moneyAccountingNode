import { Migration } from '@mikro-orm/migrations';

// Gives every live budget the default groups of categories (HAN-166) and puts
// its default categories in them by name; new budgets get both from the seed.
// The two tables below are a frozen copy of src/modules/category/defaults.ts
// on purpose: a later change of the defaults must not change what this
// migration did.

// [template_key, name], in their order.
const GROUPS = [
  ['groceries', 'Groceries'],
  ['eating_out', 'Eating Out'],
  ['household_chemicals', 'Household Chemicals & Care'],
  ['home', 'Home'],
  ['health', 'Health'],
  ['pets', 'Pets'],
  ['clothing_leisure', 'Clothing & Leisure'],
  ['electronics', 'Electronics'],
  ['other', 'Other'],
] as const;

// [category name, template_key of its group].
const CATEGORIES = [
  ['Bread', 'groceries'],
  ['Dairy', 'groceries'],
  ['Fruits', 'groceries'],
  ['Vegetables', 'groceries'],
  ['Meat & Fish', 'groceries'],
  ['Pantry', 'groceries'],
  ['Ready Meals', 'groceries'],
  ['Beverages', 'groceries'],
  ['Snacks & Sweets', 'groceries'],
  ['Frozen', 'groceries'],
  ['Eating Out', 'eating_out'],
  ['Household Chemicals', 'household_chemicals'],
  ['Household & Domestic Goods', 'household_chemicals'],
  ['Personal Hygiene', 'household_chemicals'],
  ['Cosmetics & Skin Care', 'household_chemicals'],
  ['Home & Kitchen', 'home'],
  ['Shopping Bags', 'home'],
  ['Health & Pharmacy', 'health'],
  ['Cat Supplies', 'pets'],
  ['Clothing & Shoes', 'clothing_leisure'],
  ['Sports & Outdoor', 'clothing_leisure'],
  ['Electronics', 'electronics'],
  ['Stationery & Office', 'other'],
  ['Gifts & Flowers', 'other'],
] as const;

const groupValues = GROUPS.map(
  ([key, name], position) => `('${key}', '${name}', ${String(position)})`,
).join(', ');
const categoryValues = CATEGORIES.map(
  ([name, key]) => `('${name}', '${key}')`,
).join(', ');

export class Migration20261211130000_SeedDefaultCategoryGroups extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    // A group the user made with a default name becomes the default one and
    // keeps its name, place and categories.
    this.addSql(`
      update category_groups g set template_key = d.key, updated_at = now()
      from (values ${groupValues}) as d(key, name, position), households h
      where h.id = g.household_id and h.deleted_at is null
        and g.deleted_at is null and g.template_key is null
        and lower(g.name) = lower(d.name)
        and not exists (
          select 1 from category_groups k
          where k.household_id = g.household_id and k.template_key = d.key
        );
    `);
    // The missing groups go after the budget's last live one; a taken key
    // (even of a deleted group) or name skips the group. Only groups created
    // here get categories, and only ungrouped ones: such a group has no
    // limit, so a category with one may join it (HAN-169). Deleted categories
    // join too, so what was spent on them counts in the group.
    this.addSql(`
      with created as (
        insert into category_groups (household_id, name, sort_order, template_key)
        select h.id, d.name,
               coalesce((
                 select max(g.sort_order) + 1 from category_groups g
                 where g.household_id = h.id and g.deleted_at is null
               ), 0) + d.position,
               d.key
        from households h
        cross join (values ${groupValues}) as d(key, name, position)
        where h.deleted_at is null
        on conflict do nothing
        returning id, household_id, template_key
      )
      update categories c set group_id = created.id, updated_at = now()
      from created
      join (values ${categoryValues}) as m(name, key) on m.key = created.template_key
      where c.household_id = created.household_id and c.group_id is null
        and lower(c.name) = lower(m.name);
    `);
  }

  override down(): void {
    // Nothing to undo: these groups cannot be told from the ones users rely
    // on by now, and deleting them would delete their limits.
  }
}
