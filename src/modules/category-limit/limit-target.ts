// What a spending limit is set on: a category or a group of categories
// (HAN-194). Everything that differs between the two is in this file.

/** The category or the group a limit is set on. */
export interface LimitTarget {
  type: 'category' | 'group';
  id: string;
}

/** A limit target and the household it must belong to. */
export interface LimitScope {
  householdId: string;
  target: LimitTarget;
}

interface TargetFacts {
  table: 'categories' | 'category_groups';
  /** Column of `category_limits` and `category_limit_carry_stops`. */
  column: 'category_id' | 'group_id';
  /** The target in error messages. */
  label: 'Category' | 'Category group';
  /**
   * Whether a deleted target still takes "do not carry over" marks: the
   * report lists archived categories, but never deleted groups.
   */
  markedWhenDeleted: boolean;
}

/** The only source of table and column names put into SQL for a target. */
export const TARGETS: Record<LimitTarget['type'], TargetFacts> = {
  category: {
    table: 'categories',
    column: 'category_id',
    label: 'Category',
    markedWhenDeleted: true,
  },
  group: {
    table: 'category_groups',
    column: 'group_id',
    label: 'Category group',
    markedWhenDeleted: false,
  },
};
