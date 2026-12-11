import { Migration } from '@mikro-orm/migrations';

// The same check as in AddGroupLimitTarget, copied: migrations:lint loads a
// migration as an ES module and cannot resolve an import of another one. A
// test keeps the two equal.
const GROUP_LIMIT_ROWS_GUARD_SQL = `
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

// Indexes for limits of groups (HAN-193): one open version per group, one
// "do not carry over" mark per group and period, and a household's group
// versions by start. Built concurrently, outside a transaction, each after
// dropping the INVALID index a failed build may have left (see
// AddCategoriesGroupIdIndex, HAN-190; the session timeouts are best effort).
// This migration is rolled back first, so its down() checks for group rows
// too: otherwise a refused rollback would already have lost the unique indexes.
export class Migration20261211120002_AddGroupLimitIndexes extends Migration {
  override isTransactional(): boolean {
    return false;
  }

  override up(): void {
    this.addSql(`set lock_timeout = '5s';`);
    this.addSql(`set statement_timeout = '60s';`);
    this.addSql(
      `drop index concurrently if exists "category_limits_group_open_unique";`,
    );
    this.addSql(
      `create unique index concurrently if not exists "category_limits_group_open_unique" on "category_limits" ("group_id") where "effective_to" is null;`,
    );
    this.addSql(
      `drop index concurrently if exists "category_limits_household_group_from_index";`,
    );
    this.addSql(
      `create index concurrently if not exists "category_limits_household_group_from_index" on "category_limits" ("household_id", "group_id", "effective_from");`,
    );
    this.addSql(
      `drop index concurrently if exists "category_limit_carry_stops_group_unique";`,
    );
    this.addSql(
      `create unique index concurrently if not exists "category_limit_carry_stops_group_unique" on "category_limit_carry_stops" ("group_id", "period_type", "period_start");`,
    );
  }

  override down(): void {
    this.addSql(`set lock_timeout = '5s';`);
    this.addSql(`set statement_timeout = '60s';`);
    this.addSql(GROUP_LIMIT_ROWS_GUARD_SQL);
    this.addSql(
      `drop index concurrently if exists "category_limit_carry_stops_group_unique";`,
    );
    this.addSql(
      `drop index concurrently if exists "category_limits_household_group_from_index";`,
    );
    this.addSql(
      `drop index concurrently if exists "category_limits_group_open_unique";`,
    );
  }
}
