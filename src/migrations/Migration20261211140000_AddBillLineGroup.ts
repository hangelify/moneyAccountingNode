import { Migration } from '@mikro-orm/migrations';

// A bill line's own category group (HAN-199), set only when the user picks one
// by hand: bread bought for a pet counts in "Pets" though its category is
// "Bread". Null means "the group of the line's category", so existing rows
// need no backfill. Deleting a group takes the lines back to that (set null).
// The FK is added NOT VALID and validated in the next migration (Squawk); its
// index is built concurrently in the one after.
export class Migration20261211140000_AddBillLineGroup extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "bill_sub_categories" add column "group_id" uuid null;`,
    );
    this.addSql(
      `alter table "bill_sub_categories" add constraint "bill_sub_categories_group_id_fkey" foreign key ("group_id") references "category_groups" ("id") on update no action on delete set null not valid;`,
    );
  }

  override down(): void {
    // The groups picked by hand are lost with the column.
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "bill_sub_categories" drop constraint if exists "bill_sub_categories_group_id_fkey";`,
    );
    this.addSql(
      `alter table "bill_sub_categories" drop column if exists "group_id";`,
    );
  }
}
