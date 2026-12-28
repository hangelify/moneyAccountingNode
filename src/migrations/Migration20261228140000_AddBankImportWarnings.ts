import { Migration } from '@mikro-orm/migrations';

// Uploading a statement (HAN-78): the import exists before its bank is known,
// and an unreadable file never gives one. What was not read from a statement
// is kept in `warnings`. The check is added NOT VALID and validated in the
// next migration (Squawk).
export class Migration20261228140000_AddBankImportWarnings extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    // The version still running writes no null, and only the new one creates
    // imports from a request.
    this.addSql(`
      -- squawk-ignore ban-drop-not-null
      alter table "bank_imports" alter column "bank" drop not null;
    `);
    this.addSql(
      `alter table "bank_imports" add column "warnings" jsonb not null default '[]';`,
    );
    this.addSql(
      `alter table "bank_imports" add constraint "bank_imports_bank_check" check (bank is not null or status::text not in ('pending', 'confirmed')) not valid;`,
    );
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "bank_imports" drop constraint if exists "bank_imports_bank_check";`,
    );
    this.addSql(`alter table "bank_imports" drop column if exists "warnings";`);
    // Attempts that hold no rows.
    this.addSql(`delete from "bank_imports" where "bank" is null;`);
    this.addSql(`alter table "bank_imports" alter column "bank" set not null;`);
  }
}
