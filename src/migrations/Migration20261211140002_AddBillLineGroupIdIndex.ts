import { Migration } from '@mikro-orm/migrations';

// Index on bill_sub_categories.group_id (HAN-199), partial because few lines
// have a group of their own. Built concurrently so bills can be saved
// meanwhile, hence outside a transaction; a build that failed midway leaves
// an INVALID index behind, so it is dropped first. The session timeouts are
// best effort; see AddCategoriesGroupIdIndex.
export class Migration20261211140002_AddBillLineGroupIdIndex extends Migration {
  override isTransactional(): boolean {
    return false;
  }

  override up(): void {
    this.addSql(`set lock_timeout = '5s';`);
    this.addSql(`set statement_timeout = '60s';`);
    this.addSql(
      `drop index concurrently if exists "bill_sub_categories_group_id_partial_index";`,
    );
    this.addSql(
      `create index concurrently if not exists "bill_sub_categories_group_id_partial_index" on "bill_sub_categories" ("group_id") where "group_id" is not null;`,
    );
  }

  override down(): void {
    this.addSql(`set lock_timeout = '5s';`);
    this.addSql(`set statement_timeout = '60s';`);
    this.addSql(
      `drop index concurrently if exists "bill_sub_categories_group_id_partial_index";`,
    );
  }
}
