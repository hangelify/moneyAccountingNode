import { Migration } from '@mikro-orm/migrations';

// Groups of categories (HAN-190, epic HAN-164): a new table and a nullable
// categories.group_id, so no existing row changes. A name is unique
// case-insensitively among a household's live groups and 1-40 characters;
// template_key is the app's stable key for a group it created, unique per
// household even among deleted groups. Deleting a group leaves its
// categories without one (set null). The FK on categories is added NOT VALID
// and validated in the next migration (Squawk); its index is built
// concurrently in the one after.
export class Migration20261210120000_AddCategoryGroups extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `create table "category_groups" ("id" uuid not null default gen_random_uuid(), "household_id" uuid not null, "name" text not null, "sort_order" bigint not null default 0, "template_key" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, primary key ("id"), constraint "category_groups_name_length_check" check (char_length(name) >= 1 and char_length(name) <= 40));`,
    );
    this.addSql(
      `create index "category_groups_household_id_index" on "category_groups" ("household_id");`,
    );
    this.addSql(
      `create unique index "category_groups_household_id_name_lower_unique" on "category_groups" ("household_id", lower("name")) where "deleted_at" is null;`,
    );
    this.addSql(
      `create unique index "category_groups_household_id_template_key_unique" on "category_groups" ("household_id", "template_key") where "template_key" is not null;`,
    );
    this.addSql(
      `alter table "category_groups" add constraint "category_groups_household_id_fkey" foreign key ("household_id") references "households" ("id") on update no action on delete cascade;`,
    );
    this.addSql(`alter table "categories" add column "group_id" uuid null;`);
    this.addSql(
      `alter table "categories" add constraint "categories_group_id_fkey" foreign key ("group_id") references "category_groups" ("id") on update no action on delete set null not valid;`,
    );
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "categories" drop constraint if exists "categories_group_id_fkey";`,
    );
    this.addSql(`alter table "categories" drop column if exists "group_id";`);
    this.addSql(`drop table if exists "category_groups";`);
  }
}
