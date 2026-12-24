import { Migration } from '@mikro-orm/migrations';

const INDEXES = {
  bank_transactions_household_fingerprint_unique: `create unique index concurrently if not exists "bank_transactions_household_fingerprint_unique" on "bank_transactions" ("household_id", "fingerprint") where "bank_tx_id" is null and "status" in ('created', 'linked');`,
  bank_transactions_household_bank_tx_id_unique: `create unique index concurrently if not exists "bank_transactions_household_bank_tx_id_unique" on "bank_transactions" ("household_id", "bank_tx_id") where "bank_tx_id" is not null and "status" in ('created', 'linked');`,
  bank_transactions_duplicate_of_id_index: `create index concurrently if not exists "bank_transactions_duplicate_of_id_index" on "bank_transactions" ("duplicate_of_id") where "duplicate_of_id" is not null;`,
};

// One bank transaction never becomes two bills (HAN-67), whether the bank
// gives it an id or only a fingerprint tells it. Built concurrently, outside a
// transaction, each after dropping the INVALID index a failed build may have
// left; the session timeouts are best effort (see AddCategoriesGroupIdIndex).
export class Migration20261224150002_AddBankTransactionUniqueIndexes extends Migration {
  override isTransactional(): boolean {
    return false;
  }

  override up(): void {
    this.addSql(`set lock_timeout = '5s';`);
    this.addSql(`set statement_timeout = '60s';`);
    for (const [name, create] of Object.entries(INDEXES)) {
      this.addSql(`drop index concurrently if exists "${name}";`);
      this.addSql(create);
    }
  }

  override down(): void {
    this.addSql(`set lock_timeout = '5s';`);
    this.addSql(`set statement_timeout = '60s';`);
    for (const name of Object.keys(INDEXES).toReversed()) {
      this.addSql(`drop index concurrently if exists "${name}";`);
    }
  }
}
