import { Migration } from '@mikro-orm/migrations';

// Stops a rollback while rows of groups exist: they have no category, so the
// previous schema cannot hold them.
const GROUP_ROWS_GUARD_SQL = `
  do $$
  declare
    n bigint;
  begin
    select count(*) from category_limit_carry_stops where group_id is not null into n;
    if n > 0 then
      raise exception 'category_limit_carry_stops: % group rows found, export and delete them before rolling back HAN-193', n;
    end if;
  end $$;
`;

// "Do not carry over" marks of groups of categories (HAN-193): the same
// change as AddGroupLimitTarget made to the limits, in a transaction of its
// own so it cannot deadlock with a limit being saved.
export class Migration20261211120001_AddGroupCarryStopTarget extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    // The version still running meets no null: nothing writes a row without
    // a category until HAN-195.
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
    this.addSql(GROUP_ROWS_GUARD_SQL);
    this.addSql(
      `alter table "category_limit_carry_stops" drop constraint if exists "category_limit_carry_stops_one_target";`,
    );
    this.addSql(
      `alter table "category_limit_carry_stops" drop constraint if exists "category_limit_carry_stops_group_id_fkey";`,
    );
    this.addSql(
      `alter table "category_limit_carry_stops" drop column if exists "group_id";`,
    );
    this.addSql(
      `alter table "category_limit_carry_stops" alter column "category_id" set not null;`,
    );
  }
}
