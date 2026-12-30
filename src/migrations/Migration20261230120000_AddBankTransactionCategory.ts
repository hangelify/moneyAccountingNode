import { Migration } from '@mikro-orm/migrations';

// The category the AI suggests for a row of a pending bank import (HAN-79).
// The constraints are added NOT VALID and validated in the next migration
// (Squawk). No row has a suggestion yet, so nothing is filled in.
export class Migration20261230120000_AddBankTransactionCategory extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "bank_transactions" add column "category_id" uuid null, add column "sub_category_id" uuid null, add column "category_confidence" numeric(5,4) null;`,
    );
    this.addSql(
      `alter table "bank_transactions" add constraint "bank_transactions_category_id_fkey" foreign key ("category_id") references "categories" ("id") on update no action on delete no action not valid;`,
    );
    this.addSql(
      `alter table "bank_transactions" add constraint "bank_transactions_sub_category_id_fkey" foreign key ("sub_category_id") references "sub_categories" ("id") on update no action on delete no action not valid;`,
    );
    this.addSql(
      `alter table "bank_transactions" add constraint "bank_transactions_category_check" check (category_confidence between 0 and 1 and (category_id is null or category_confidence is not null) and (sub_category_id is null or category_id is not null)) not valid;`,
    );
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "bank_transactions" drop constraint if exists "bank_transactions_category_check", drop constraint if exists "bank_transactions_sub_category_id_fkey", drop constraint if exists "bank_transactions_category_id_fkey";`,
    );
    this.addSql(
      `alter table "bank_transactions" drop column if exists "category_confidence", drop column if exists "sub_category_id", drop column if exists "category_id";`,
    );
  }
}
