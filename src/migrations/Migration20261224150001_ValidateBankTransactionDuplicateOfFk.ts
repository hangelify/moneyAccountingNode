import { Migration } from '@mikro-orm/migrations';

// Validates the FK added NOT VALID by AddBankTransactionDuplicateOf (HAN-67)
// in a transaction of its own, so rows can be written while it scans.
export class Migration20261224150001_ValidateBankTransactionDuplicateOfFk extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "bank_transactions" validate constraint "bank_transactions_duplicate_of_id_fkey";`,
    );
  }

  override down(): void {
    // A validated constraint cannot be made NOT VALID again; the previous
    // migration's down drops it.
  }
}
