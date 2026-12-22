import { Migration } from '@mikro-orm/migrations';

// The household a copy was made from when its owner deleted a shared
// household (HAN-163), so a member's client can find its copy by the old id.
// Households are only soft-deleted, so the link stays valid; set null keeps
// hard deletes (test cleanups) from failing on it. No index: never filtered.
// A nullable column without a default is added without a table scan; the
// FK is added NOT VALID and validated in the next migration (Squawk).
export class Migration20261203100000_AddHouseholdCopiedFrom extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "households" add column "copied_from_id" uuid null;`,
    );
    this.addSql(
      `alter table "households" add constraint "households_copied_from_id_fkey" foreign key ("copied_from_id") references "households" ("id") on update no action on delete set null not valid;`,
    );
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "households" drop constraint "households_copied_from_id_fkey";`,
    );
    this.addSql(`alter table "households" drop column "copied_from_id";`);
  }
}
