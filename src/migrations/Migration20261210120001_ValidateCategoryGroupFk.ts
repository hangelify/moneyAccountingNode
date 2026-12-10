import { Migration } from '@mikro-orm/migrations';

// Validates the FK added NOT VALID by AddCategoryGroups (HAN-190) in a
// transaction of its own: VALIDATE takes only a SHARE UPDATE EXCLUSIVE lock,
// so writes to categories go on while it scans.
export class Migration20261210120001_ValidateCategoryGroupFk extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "categories" validate constraint "categories_group_id_fkey";`,
    );
  }

  override down(): void {
    // A validated constraint cannot be made NOT VALID again; the previous
    // migration's down drops it.
  }
}
