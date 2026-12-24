import { Migration } from '@mikro-orm/migrations';

// The transaction of an earlier import that a row repeats (HAN-67). The FK is
// added NOT VALID and validated in the next migration (Squawk); the indexes
// are built concurrently in the one after.
export class Migration20261224150000_AddBankTransactionDuplicateOf extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "bank_transactions" add column "duplicate_of_id" uuid null;`,
    );
    this.addSql(
      `alter table "bank_transactions" add constraint "bank_transactions_duplicate_of_id_fkey" foreign key ("duplicate_of_id") references "bank_transactions" ("id") on update no action on delete set null not valid;`,
    );
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "bank_transactions" drop constraint if exists "bank_transactions_duplicate_of_id_fkey";`,
    );
    this.addSql(
      `alter table "bank_transactions" drop column if exists "duplicate_of_id";`,
    );
  }
}
