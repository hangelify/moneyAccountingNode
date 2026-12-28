import type { Rel } from '@mikro-orm/core';
import {
  Entity,
  Property,
  BeforeCreate,
  BeforeUpdate,
  ManyToOne,
  Index,
  Check,
  Enum,
} from '@mikro-orm/decorators/legacy';
import { BaseEntity } from './base.entity';
import { Category } from './category.entity';
import { Household } from './household.entity';
import { SubCategory } from './sub-category.entity';
import { MarketCategorySource } from '../types/market-category-source.enum';

@Entity({ tableName: 'markets' })
@Index({
  name: 'markets_household_id_index',
  expression:
    'create index "markets_household_id_index" on "markets" ("household_id") where "deleted_at" is null',
})
// One live market per name in a household, ignoring case.
@Index({
  name: 'markets_household_id_lower_name_unique',
  expression:
    'create unique index "markets_household_id_lower_name_unique" on "markets" ("household_id", lower("name")) where "deleted_at" is null',
})
@Check({
  name: 'markets_category_check',
  expression:
    '(category_id is null) = (category_source is null) and (category_id is null) = (category_set_at is null) and (sub_category_id is null or category_id is not null)',
})
export class Market extends BaseEntity {
  @Property({ type: 'varchar', length: 255, nullable: false })
  name!: string;

  @Property({ type: 'varchar', length: 500, nullable: true })
  address?: string;

  @Property({ type: 'varchar', length: 255, nullable: true })
  city?: string;

  @Property({ type: 'varchar', length: 2, nullable: true })
  country?: string;

  @ManyToOne(() => Household, {
    nullable: false,
    deleteRule: 'cascade',
    updateRule: 'no action',
    foreignKeyName: 'markets_household_id_fkey',
  })
  household!: Rel<Household>;

  /**
   * The category of the market's future bank expenses (HAN-73). It may be
   * deleted by now: market-category.ts decides whether it still acts.
   */
  @ManyToOne(() => Category, {
    nullable: true,
    deleteRule: 'no action',
    updateRule: 'no action',
    foreignKeyName: 'markets_category_id_fkey',
  })
  category?: Rel<Category> | null;

  @ManyToOne(() => SubCategory, {
    nullable: true,
    deleteRule: 'no action',
    updateRule: 'no action',
    foreignKeyName: 'markets_sub_category_id_fkey',
  })
  sub_category?: Rel<SubCategory> | null;

  /** Set, as `category_set_at`, exactly when `category` is. */
  @Enum({
    items: () => MarketCategorySource,
    type: 'enum',
    nativeEnumName: 'market_category_source',
    nullable: true,
  })
  category_source?: MarketCategorySource | null;

  @Property({ type: 'timestamptz', nullable: true })
  category_set_at?: Date | null;

  @Property({ type: 'timestamptz', nullable: false, defaultRaw: 'NOW()' })
  created_at!: Date;

  @Property({ type: 'timestamptz', nullable: false, defaultRaw: 'NOW()' })
  updated_at!: Date;

  @Property({ type: 'timestamptz', nullable: true })
  deleted_at?: Date;

  @BeforeCreate()
  beforeCreate() {
    this.created_at = new Date();
    this.updated_at = new Date();
  }

  @BeforeUpdate()
  beforeUpdate() {
    this.updated_at = new Date();
  }
}
