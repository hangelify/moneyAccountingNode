import { Migration } from '@mikro-orm/migrations';

// A household imports a statement file once (HAN-68); a cancelled or failed
// import does not hold its file. Built concurrently, outside a transaction,
// after dropping the INVALID index a failed build may have left; the session
// timeouts are best effort (see AddCategoriesGroupIdIndex).
export class Migration20261224160000_AddBankImportFileUnique extends Migration {
  override isTransactional(): boolean {
    return false;
  }

  override up(): void {
    this.addSql(`set lock_timeout = '5s';`);
    this.addSql(`set statement_timeout = '60s';`);
    this.addSql(
      `drop index concurrently if exists "bank_imports_household_file_unique";`,
    );
    this.addSql(
      `create unique index concurrently if not exists "bank_imports_household_file_unique" on "bank_imports" ("household_id", "file_sha256") where "status" not in ('cancelled', 'failed');`,
    );
  }

  override down(): void {
    this.addSql(`set lock_timeout = '5s';`);
    this.addSql(`set statement_timeout = '60s';`);
    this.addSql(
      `drop index concurrently if exists "bank_imports_household_file_unique";`,
    );
  }
}
