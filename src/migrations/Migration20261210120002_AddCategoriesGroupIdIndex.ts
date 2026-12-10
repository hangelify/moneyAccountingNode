import { Migration } from '@mikro-orm/migrations';

// Index on categories.group_id (HAN-190), built concurrently so writes to
// categories go on meanwhile; concurrent builds cannot run in a transaction,
// hence isTransactional() false (and migrations.allOrNothing false, or the
// build would wait on locks of the shared transaction). A build that failed
// midway leaves an INVALID index behind, so it is dropped first and a rerun
// ends with one valid index. MikroORM runs non-transactional queries through
// the pool without pinning a connection: the session timeouts are best effort
// (the CLI holds a single connection in practice).
export class Migration20261210120002_AddCategoriesGroupIdIndex extends Migration {
  override isTransactional(): boolean {
    return false;
  }

  override up(): void {
    this.addSql(`set lock_timeout = '5s';`);
    this.addSql(`set statement_timeout = '60s';`);
    this.addSql(
      `drop index concurrently if exists "categories_group_id_index";`,
    );
    this.addSql(
      `create index concurrently if not exists "categories_group_id_index" on "categories" ("group_id");`,
    );
  }

  override down(): void {
    this.addSql(`set lock_timeout = '5s';`);
    this.addSql(`set statement_timeout = '60s';`);
    this.addSql(
      `drop index concurrently if exists "categories_group_id_index";`,
    );
  }
}
