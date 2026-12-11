import { Migration } from '@mikro-orm/migrations';

/**
 * Stops a rollback while limits or marks of groups exist: they have no
 * category, so the previous schema cannot hold them. Shared with the index
 * migration, which is rolled back first, and with the migration tests.
 */
export const GROUP_LIMIT_ROWS_GUARD_SQL = `
  do $$
  declare
    n bigint;
  begin
    select (select count(*) from category_limits where group_id is not null)
         + (select count(*) from category_limit_carry_stops where group_id is not null)
      into n;
    if n > 0 then
      raise exception 'category_limits/category_limit_carry_stops: % group rows found, export and delete them before rolling back HAN-193', n;
    end if;
  end $$;
`;

// Limits on groups of categories (HAN-193, epic HAN-164): a limit and a "do
// not carry over" mark target either a category or a group, exactly one, so
// category_id becomes nullable next to a new group_id. Existing rows keep
// their category. Deleting a group row deletes its limits and marks. The
// foreign keys and checks are added NOT VALID and validated in the next
// migration (Squawk); the indexes are built concurrently in the one after.
export class Migration20261211120000_AddGroupLimitTarget extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);

    // The version still running meets no null: nothing writes a row without
    // a category until HAN-195.
    this.addSql(`
      -- squawk-ignore ban-drop-not-null
      alter table "category_limits" alter column "category_id" drop not null;
    `);
    this.addSql(
      `alter table "category_limits" add column "group_id" uuid null;`,
    );
    this.addSql(
      `alter table "category_limits" add constraint "category_limits_group_id_fkey" foreign key ("group_id") references "category_groups" ("id") on update no action on delete cascade not valid;`,
    );
    this.addSql(
      `alter table "category_limits" add constraint "category_limits_one_target" check (num_nonnulls(category_id, group_id) = 1) not valid;`,
    );

    // Same reason as above.
    this.addSql(`
      -- squawk-ignore ban-drop-not-null
      alter table "category_limit_carry_stops" alter column "category_id" drop not null;
    `);
    this.addSql(
      `alter table "category_limit_carry_stops" add column "group_id" uuid null;`,
    );
    this.addSql(
      `alter table "category_limit_carry_stops" add constraint "category_limit_carry_stops_group_id_fkey" foreign key ("group_id") references "category_groups" ("id") on update no action on delete cascade not valid;`,
    );
    this.addSql(
      `alter table "category_limit_carry_stops" add constraint "category_limit_carry_stops_one_target" check (num_nonnulls(category_id, group_id) = 1) not valid;`,
    );
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(GROUP_LIMIT_ROWS_GUARD_SQL);
    for (const table of ['category_limit_carry_stops', 'category_limits']) {
      this.addSql(
        `alter table "${table}" drop constraint if exists "${table}_one_target";`,
      );
      this.addSql(
        `alter table "${table}" drop constraint if exists "${table}_group_id_fkey";`,
      );
      this.addSql(`alter table "${table}" drop column if exists "group_id";`);
      this.addSql(
        `alter table "${table}" alter column "category_id" set not null;`,
      );
    }
  }
}
