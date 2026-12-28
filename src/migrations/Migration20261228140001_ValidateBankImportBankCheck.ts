import { Migration } from '@mikro-orm/migrations';

// Validates the check added NOT VALID by AddBankImportWarnings (HAN-78) in a
// transaction of its own, so rows can be written while it scans.
export class Migration20261228140001_ValidateBankImportBankCheck extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "bank_imports" validate constraint "bank_imports_bank_check";`,
    );
  }

  override down(): void {
    // A validated constraint cannot be made NOT VALID again; the previous
    // migration's down drops it.
  }
}
