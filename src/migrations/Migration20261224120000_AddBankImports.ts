import { Migration } from '@mikro-orm/migrations';

const BANK_IMPORTS = `
  create table "bank_imports" (
    "id" uuid not null default gen_random_uuid(),
    "household_id" uuid not null,
    "bank" "bank_code" not null,
    "format" "bank_statement_format" not null,
    "file_sha256" text not null,
    "status" "bank_import_status" not null default 'processing',
    "error_code" "bank_import_error" null,
    "created_by_user_id" uuid null,
    "created_at" timestamptz not null default now(),
    "confirmed_at" timestamptz null,
    primary key ("id"),
    constraint "bank_imports_id_household_unique" unique ("id", "household_id"),
    constraint "bank_imports_household_id_fkey"
      foreign key ("household_id") references "households" ("id")
      on update no action on delete cascade,
    constraint "bank_imports_created_by_user_id_fkey"
      foreign key ("created_by_user_id") references "users" ("id")
      on update no action on delete set null,
    constraint "bank_imports_file_sha256_check"
      check (char_length(file_sha256) = 64),
    constraint "bank_imports_error_code_check"
      check ((status::text = 'failed') = (error_code is not null)),
    constraint "bank_imports_confirmed_at_check"
      check ((status::text = 'confirmed') = (confirmed_at is not null))
  );
`;

// The composite key keeps a transaction in the household of its import. Numeric
// columns accept NaN, which passes `<> 0` and `>= 0`, so the checks name it.
const BANK_TRANSACTIONS = `
  create table "bank_transactions" (
    "id" uuid not null default gen_random_uuid(),
    "household_id" uuid not null,
    "import_id" uuid not null,
    "row_index" bigint not null,
    "account_mask" text null,
    "operation_date" date not null,
    "booking_date" date null,
    "amount" numeric(19,2) not null,
    "currency" "currency_enum" not null,
    "original_amount" numeric(19,2) null,
    "original_currency" "currency_enum" null,
    "fee" numeric(19,2) null,
    "balance_after" numeric(19,2) null,
    "raw_merchant" text not null,
    "raw_description" text null,
    "bank_tx_id" text null,
    "fingerprint" text not null,
    "type" "bank_transaction_type" not null,
    "status" "bank_transaction_status" not null default 'new',
    "bill_id" uuid null,
    primary key ("id"),
    constraint "bank_transactions_import_row_unique" unique ("import_id", "row_index"),
    constraint "bank_transactions_household_id_fkey"
      foreign key ("household_id") references "households" ("id")
      on update no action on delete cascade,
    constraint "bank_transactions_import_household_fkey"
      foreign key ("import_id", "household_id")
      references "bank_imports" ("id", "household_id")
      on update no action on delete cascade,
    constraint "bank_transactions_bill_id_fkey"
      foreign key ("bill_id") references "bills" ("id")
      on update no action on delete set null,
    constraint "bank_transactions_account_mask_check"
      check (char_length(account_mask) <= 4),
    constraint "bank_transactions_fingerprint_check"
      check (char_length(fingerprint) = 64),
    constraint "bank_transactions_original_check"
      check (((original_amount is null) = (original_currency is null)) and original_amount <> 'NaN'::numeric),
    constraint "bank_transactions_amount_check" check (amount <> 0 and amount <> 'NaN'::numeric),
    constraint "bank_transactions_fee_check" check (fee >= 0 and fee <> 'NaN'::numeric),
    constraint "bank_transactions_balance_after_check"
      check (balance_after <> 'NaN'::numeric),
    constraint "bank_transactions_row_index_check" check (row_index >= 0)
  );
`;

// Imports of bank statements and their transactions (HAN-66). Both tables
// are new, so their indexes and constraints lock nothing in use.
export class Migration20261224120000_AddBankImports extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);

    this.addSql(`create type "bank_code" as enum ('maib');`);
    this.addSql(`create type "bank_statement_format" as enum ('pdf');`);
    this.addSql(
      `create type "bank_import_status" as enum ('processing', 'pending', 'confirmed', 'cancelled', 'failed');`,
    );
    this.addSql(
      `create type "bank_import_error" as enum ('unsupported_file', 'parse_failed', 'internal_error');`,
    );
    this.addSql(
      `create type "bank_transaction_type" as enum ('expense', 'income', 'transfer', 'cash_withdrawal', 'refund');`,
    );
    this.addSql(
      `create type "bank_transaction_status" as enum ('new', 'created', 'linked', 'already_imported', 'skipped', 'skipped_by_user');`,
    );

    this.addSql(BANK_IMPORTS);
    this.addSql(
      `create index "bank_imports_household_created_index" on "bank_imports" ("household_id", "created_at" desc);`,
    );
    this.addSql(
      `create index "bank_imports_created_by_user_id_index" on "bank_imports" ("created_by_user_id");`,
    );

    this.addSql(BANK_TRANSACTIONS);
    this.addSql(
      `create index "bank_transactions_household_date_index" on "bank_transactions" ("household_id", "operation_date");`,
    );
    this.addSql(
      `create index "bank_transactions_bill_id_index" on "bank_transactions" ("bill_id") where "bill_id" is not null;`,
    );
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(`drop table if exists "bank_transactions";`);
    this.addSql(`drop table if exists "bank_imports";`);
    for (const type of [
      'bank_transaction_status',
      'bank_transaction_type',
      'bank_import_error',
      'bank_import_status',
      'bank_statement_format',
      'bank_code',
    ]) {
      this.addSql(`drop type if exists "${type}";`);
    }
  }
}
