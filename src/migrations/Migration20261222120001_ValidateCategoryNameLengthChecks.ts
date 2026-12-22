import { Migration } from '@mikro-orm/migrations';

// Validates the checks added NOT VALID by AddCategoryNameLengthChecks (HAN-57)
// in a transaction of its own: VALIDATE takes only a SHARE UPDATE EXCLUSIVE
// lock, so writes continue while it scans.
export class Migration20261222120001_ValidateCategoryNameLengthChecks extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "categories" validate constraint "categories_name_length_check";`,
    );
    this.addSql(
      `alter table "sub_categories" validate constraint "sub_categories_name_length_check";`,
    );
  }

  override down(): void {
    // A validated constraint cannot be made NOT VALID again; the previous
    // migration's down drops it.
  }
}
