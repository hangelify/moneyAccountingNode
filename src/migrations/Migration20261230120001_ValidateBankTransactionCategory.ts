import { Migration } from '@mikro-orm/migrations';

// Validates the constraints added NOT VALID by AddBankTransactionCategory
// (HAN-79) in a transaction of its own, so rows can be written while it scans.
export class Migration20261230120001_ValidateBankTransactionCategory extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    for (const name of [
      'bank_transactions_category_id_fkey',
      'bank_transactions_sub_category_id_fkey',
      'bank_transactions_category_check',
    ]) {
      this.addSql(
        `alter table "bank_transactions" validate constraint "${name}";`,
      );
    }
  }

  override down(): void {
    // A validated constraint cannot be made NOT VALID again; the previous
    // migration's down drops them.
  }
}
