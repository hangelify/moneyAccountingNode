import { Migration } from '@mikro-orm/migrations';

// Stops a rollback while rows of groups exist: they have no category, so the
// previous schema cannot hold them.
const GROUP_ROWS_GUARD_SQL = `
  do $$
  declare
    n bigint;
  begin
    select count(*) from category_limits where group_id is not null into n;
    if n > 0 then
      raise exception 'category_limits: % group rows found, export and delete them before rolling back HAN-193', n;
    end if;
  end $$;
`;

// Limits on groups of categories (HAN-193, epic HAN-164): a limit targets
// either a category or a group, exactly one, so category_id becomes nullable
// next to a new group_id. Existing rows keep their category. Deleting a group
// row deletes its limits. Only this table is changed here: saving a limit
// locks the "do not carry over" marks first and the limits second, so one
// transaction changing both could deadlock with it; the marks follow in the
// next migration. The foreign key and the check are added NOT VALID and
// validated after that (Squawk); the indexes are built concurrently last.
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
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(GROUP_ROWS_GUARD_SQL);
    this.addSql(
      `alter table "category_limits" drop constraint if exists "category_limits_one_target";`,
    );
    this.addSql(
      `alter table "category_limits" drop constraint if exists "category_limits_group_id_fkey";`,
    );
    this.addSql(
      `alter table "category_limits" drop column if exists "group_id";`,
    );
    this.addSql(
      `alter table "category_limits" alter column "category_id" set not null;`,
    );
  }
}
