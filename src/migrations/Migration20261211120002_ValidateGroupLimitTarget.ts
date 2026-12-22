import { Migration } from '@mikro-orm/migrations';

// Validates the foreign keys and checks added NOT VALID by
// AddGroupLimitTarget and AddGroupCarryStopTarget (HAN-193): VALIDATE takes
// only a SHARE UPDATE EXCLUSIVE lock, so limits can be written while it scans.
export class Migration20261211120002_ValidateGroupLimitTarget extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "category_limits" validate constraint "category_limits_group_id_fkey";`,
    );
    this.addSql(
      `alter table "category_limits" validate constraint "category_limits_one_target";`,
    );
    this.addSql(
      `alter table "category_limit_carry_stops" validate constraint "category_limit_carry_stops_group_id_fkey";`,
    );
    this.addSql(
      `alter table "category_limit_carry_stops" validate constraint "category_limit_carry_stops_one_target";`,
    );
  }

  override down(): void {
    // A validated constraint cannot be made NOT VALID again; the down of
    // the migration that added it drops it.
  }
}
