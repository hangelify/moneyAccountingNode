import { Migration } from '@mikro-orm/migrations';

// Validates the FK added NOT VALID by AddBillLineGroup (HAN-199) in a
// transaction of its own: VALIDATE takes only a SHARE UPDATE EXCLUSIVE lock,
// so bills can be saved while it scans.
export class Migration20261211140001_ValidateBillLineGroupFk extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "bill_sub_categories" validate constraint "bill_sub_categories_group_id_fkey";`,
    );
  }

  override down(): void {
    // A validated constraint cannot be made NOT VALID again; the previous
    // migration's down drops it.
  }
}
