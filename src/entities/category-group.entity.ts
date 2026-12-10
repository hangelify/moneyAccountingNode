import type { Rel } from '@mikro-orm/core';
import {
  Entity,
  Property,
  BeforeCreate,
  BeforeUpdate,
  ManyToOne,
  Index,
  Check,
} from '@mikro-orm/decorators/legacy';
import { BaseEntity } from './base.entity';
import { Household } from './household.entity';

/**
 * A household's group of categories (HAN-164): a category belongs to at most
 * one group. `template_key` is the app's stable key for a group it created
 * (default groups, the catalogue): the user may rename the group, the key
 * stays, and it is unique per household even among deleted groups, so
 * seeding again never brings back a group the user deleted.
 */
@Entity({ tableName: 'category_groups' })
@Index({
  name: 'category_groups_household_id_index',
  properties: ['household'],
})
// Case-insensitive unique name among a household's live groups.
@Index({
  name: 'category_groups_household_id_name_lower_unique',
  expression:
    'create unique index "category_groups_household_id_name_lower_unique" on "category_groups" ("household_id", lower("name")) where "deleted_at" is null',
})
@Index({
  name: 'category_groups_household_id_template_key_unique',
  expression:
    'create unique index "category_groups_household_id_template_key_unique" on "category_groups" ("household_id", "template_key") where "template_key" is not null',
})
@Check({
  name: 'category_groups_name_length_check',
  expression: 'char_length(name) >= 1 and char_length(name) <= 40',
})
export class CategoryGroup extends BaseEntity {
  @ManyToOne(() => Household, {
    nullable: false,
    deleteRule: 'cascade',
    updateRule: 'no action',
    foreignKeyName: 'category_groups_household_id_fkey',
  })
  household!: Rel<Household>;

  @Property({ type: 'text', nullable: false })
  name!: string;

  @Property({
    type: 'bigint',
    runtimeType: 'number',
    nullable: false,
    defaultRaw: '0',
  })
  sort_order = 0;

  @Property({ type: 'text', nullable: true })
  template_key?: string | null;

  @Property({ type: 'timestamptz', nullable: false, defaultRaw: 'NOW()' })
  created_at!: Date;

  @Property({ type: 'timestamptz', nullable: false, defaultRaw: 'NOW()' })
  updated_at!: Date;

  @Property({ type: 'timestamptz', nullable: true })
  deleted_at?: Date;

  @BeforeCreate()
  beforeCreate(): void {
    this.created_at = new Date();
    this.updated_at = new Date();
  }

  @BeforeUpdate()
  beforeUpdate(): void {
    this.updated_at = new Date();
  }
}
