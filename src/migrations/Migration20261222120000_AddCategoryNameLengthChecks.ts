import { Migration } from '@mikro-orm/migrations';

// Category and sub-category names are 1-40 characters (HAN-57), as group names
// already are. Production holds no name outside that range (checked before the
// release), so the constraints only guard new writes and no row is rewritten. They are
// added NOT VALID and validated in the next migration (Squawk).
export class Migration20261222120000_AddCategoryNameLengthChecks extends Migration {
  override up(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "categories" add constraint "categories_name_length_check" check (char_length(name) >= 1 and char_length(name) <= 40) not valid;`,
    );
    this.addSql(
      `alter table "sub_categories" add constraint "sub_categories_name_length_check" check (char_length(name) >= 1 and char_length(name) <= 40) not valid;`,
    );
  }

  override down(): void {
    this.addSql(`set local lock_timeout = '5s';`);
    this.addSql(`set local statement_timeout = '60s';`);
    this.addSql(
      `alter table "sub_categories" drop constraint if exists "sub_categories_name_length_check";`,
    );
    this.addSql(
      `alter table "categories" drop constraint if exists "categories_name_length_check";`,
    );
  }
}
